use enki_remote_transport::{DeviceError, example_snapshot, read_on_connect, serve};
use rcgen::{
    BasicConstraints, CertificateParams, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair,
    KeyUsagePurpose,
};
use tokio::{net::TcpListener, sync::oneshot};
use tonic::{
    Code,
    transport::{Certificate, Identity},
};

struct Ca {
    issuer: Issuer<'static, KeyPair>,
    certificate: Certificate,
}
impl Ca {
    fn ephemeral() -> Self {
        let mut params = CertificateParams::default();
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        params.key_usages = vec![KeyUsagePurpose::KeyCertSign];
        let key = KeyPair::generate().unwrap();
        let certificate = Certificate::from_pem(params.self_signed(&key).unwrap().pem());
        Self {
            issuer: Issuer::new(params, key),
            certificate,
        }
    }
    fn issue(&self, name: &str, usage: ExtendedKeyUsagePurpose) -> Identity {
        let mut params = CertificateParams::new(vec![name.to_owned()]).unwrap();
        params.extended_key_usages = vec![usage];
        let key = KeyPair::generate().unwrap();
        Identity::from_pem(
            params.signed_by(&key, &self.issuer).unwrap().pem(),
            key.serialize_pem(),
        )
    }
}

#[tokio::test]
async fn authenticated_http2_requests_keep_revision_and_reject_wrong_peer_or_protocol() {
    let hub_ca = Ca::ephemeral();
    let device_ca = Ca::ephemeral();
    let foreign_ca = Ca::ephemeral();
    let device = device_ca.issue("device-fixture", ExtendedKeyUsagePurpose::ClientAuth);
    let hub = hub_ca.issue("localhost", ExtendedKeyUsagePurpose::ServerAuth);
    let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = socket.local_addr().unwrap();
    let (stop, stopped) = oneshot::channel();
    let server = tokio::spawn(serve(socket, hub, device_ca.certificate, async {
        let _ = stopped.await;
    }));
    for revision in [7, 8] {
        let ack = read_on_connect(
            addr,
            device.clone(),
            hub_ca.certificate.clone(),
            1,
            example_snapshot(revision),
        )
        .await
        .unwrap();
        assert_eq!((ack.request_id, ack.revision), (1, revision));
    }
    let protocol_error = read_on_connect(
        addr,
        device.clone(),
        hub_ca.certificate.clone(),
        2,
        example_snapshot(1),
    )
    .await
    .unwrap_err();
    assert!(
        matches!(protocol_error, DeviceError::Protocol(status) if status.code() == Code::FailedPrecondition)
    );
    let invalid_snapshot = read_on_connect(
        addr,
        device.clone(),
        hub_ca.certificate.clone(),
        1,
        example_snapshot(0),
    )
    .await
    .unwrap_err();
    assert!(
        matches!(invalid_snapshot, DeviceError::Protocol(status) if status.code() == Code::InvalidArgument)
    );
    let foreign_device = foreign_ca.issue("foreign", ExtendedKeyUsagePurpose::ClientAuth);
    assert!(
        read_on_connect(
            addr,
            foreign_device,
            hub_ca.certificate,
            1,
            example_snapshot(8)
        )
        .await
        .is_err()
    );
    assert!(
        read_on_connect(addr, device, foreign_ca.certificate, 1, example_snapshot(8))
            .await
            .is_err()
    );
    stop.send(()).unwrap();
    server.await.unwrap().unwrap();
}
