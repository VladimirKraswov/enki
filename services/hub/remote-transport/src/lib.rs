//! Read-only tonic/HTTP2 migration proof. It is not wired to the installed Hub.
use std::{net::SocketAddr, time::Duration};
use tokio::{net::TcpListener, sync::mpsc, time::timeout};
use tokio_stream::wrappers::{ReceiverStream, TcpListenerStream};
use tonic::{
    Request, Response, Status, Streaming,
    transport::{Certificate, ClientTlsConfig, Endpoint, Identity, Server, ServerTlsConfig},
};

pub mod protocol {
    tonic::include_proto!("enki.remote.v1");
}
use protocol::{
    Acknowledged, DeviceFrame, Hello, HubFrame, ReadSnapshot, Snapshot, SnapshotSettings,
    device_frame, hub_frame,
    remote_transport_client::RemoteTransportClient,
    remote_transport_server::{RemoteTransport, RemoteTransportServer},
};

const V1: u32 = 1;
const REQUEST_ID: u64 = 1;
const DEADLINE: Duration = Duration::from_secs(2);
const MESSAGE_LIMIT: usize = 4096;

struct ReadOnlyHub;

async fn next<T>(input: &mut Streaming<T>) -> Result<T, Status> {
    timeout(DEADLINE, input.message())
        .await
        .map_err(|_| Status::deadline_exceeded("frame timeout"))??
        .ok_or_else(|| Status::failed_precondition("peer closed the stream"))
}

#[tonic::async_trait]
impl RemoteTransport for ReadOnlyHub {
    type SynchronizeStream = ReceiverStream<Result<HubFrame, Status>>;

    async fn synchronize(
        &self,
        request: Request<Streaming<DeviceFrame>>,
    ) -> Result<Response<Self::SynchronizeStream>, Status> {
        let mut input = request.into_inner();
        let first = next(&mut input).await?;
        if !matches!(
            first.body,
            Some(device_frame::Body::Hello(Hello { version: V1 }))
        ) {
            return Err(Status::failed_precondition(
                "unsupported protocol or missing hello",
            ));
        }
        let (send, frames) = mpsc::channel(2);
        send.try_send(Ok(HubFrame {
            body: Some(hub_frame::Body::ReadSnapshot(ReadSnapshot {
                request_id: REQUEST_ID,
            })),
        }))
        .map_err(|_| Status::internal("could not queue read"))?;
        tokio::spawn(async move {
            let ack = match next(&mut input).await {
                Ok(DeviceFrame {
                    body: Some(device_frame::Body::Snapshot(snapshot)),
                }) if snapshot.request_id == REQUEST_ID
                    && snapshot.revision > 0
                    && snapshot.settings.is_some() =>
                {
                    Ok(HubFrame {
                        body: Some(hub_frame::Body::Acknowledged(Acknowledged {
                            request_id: REQUEST_ID,
                            revision: snapshot.revision,
                        })),
                    })
                }
                Ok(_) => Err(Status::invalid_argument("invalid snapshot envelope")),
                Err(error) => Err(error),
            };
            let _ = send.send(ack).await;
        });
        Ok(Response::new(ReceiverStream::new(frames)))
    }
}

/// This proof binds loopback only. The dedicated client CA must be generated
/// for the test, not shared with the production Hub, browser or release signer.
pub async fn serve(
    listener: TcpListener,
    identity: Identity,
    device_ca: Certificate,
    shutdown: impl Future<Output = ()>,
) -> Result<(), tonic::transport::Error> {
    assert!(
        listener
            .local_addr()
            .is_ok_and(|addr| addr.ip().is_loopback()),
        "test transport requires loopback"
    );
    Server::builder()
        .tls_config(
            ServerTlsConfig::new()
                .identity(identity)
                .client_ca_root(device_ca),
        )?
        .add_service(
            RemoteTransportServer::new(ReadOnlyHub).max_decoding_message_size(MESSAGE_LIMIT),
        )
        .serve_with_incoming_shutdown(TcpListenerStream::new(listener), shutdown)
        .await
}

#[derive(Debug)]
pub enum DeviceError {
    Transport(tonic::transport::Error),
    Protocol(Box<Status>),
}
impl From<tonic::transport::Error> for DeviceError {
    fn from(error: tonic::transport::Error) -> Self {
        Self::Transport(error)
    }
}
impl From<Status> for DeviceError {
    fn from(error: Status) -> Self {
        Self::Protocol(Box::new(error))
    }
}

pub async fn read_on_connect(
    addr: SocketAddr,
    identity: Identity,
    hub_ca: Certificate,
    version: u32,
    snapshot: Snapshot,
) -> Result<Acknowledged, DeviceError> {
    if !addr.ip().is_loopback() {
        return Err(Status::invalid_argument("loopback only").into());
    }
    let channel = Endpoint::from_shared(format!("https://{addr}"))?
        .tls_config(
            ClientTlsConfig::new()
                .domain_name("localhost")
                .ca_certificate(hub_ca)
                .identity(identity),
        )?
        .connect_timeout(DEADLINE)
        .connect()
        .await?;
    let mut client = RemoteTransportClient::new(channel).max_decoding_message_size(MESSAGE_LIMIT);
    let (send, frames) = mpsc::channel(2);
    send.send(DeviceFrame {
        body: Some(device_frame::Body::Hello(Hello { version })),
    })
    .await
    .map_err(|_| Status::unavailable("could not send hello"))?;
    let mut request = Request::new(ReceiverStream::new(frames));
    request.set_timeout(DEADLINE);
    let mut incoming = timeout(DEADLINE, client.synchronize(request))
        .await
        .map_err(|_| Status::deadline_exceeded("no handshake"))??
        .into_inner();
    let Some(hub_frame::Body::ReadSnapshot(read)) = next(&mut incoming).await?.body else {
        return Err(Status::failed_precondition("expected snapshot request").into());
    };
    let revision = snapshot.revision;
    send.send(DeviceFrame {
        body: Some(device_frame::Body::Snapshot(Snapshot {
            request_id: read.request_id,
            ..snapshot
        })),
    })
    .await
    .map_err(|_| Status::unavailable("could not send snapshot"))?;
    match next(&mut incoming).await?.body {
        Some(hub_frame::Body::Acknowledged(ack))
            if ack.request_id == read.request_id && ack.revision == revision =>
        {
            Ok(ack)
        }
        _ => Err(Status::failed_precondition("expected matching acknowledgement").into()),
    }
}

pub fn example_snapshot(revision: u64) -> Snapshot {
    Snapshot {
        request_id: 0,
        revision,
        settings: Some(SnapshotSettings {
            browser_enabled: true,
            lsp_enabled: false,
            compaction_enabled: true,
        }),
    }
}
