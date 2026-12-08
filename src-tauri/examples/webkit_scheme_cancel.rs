//! Standalone macOS acceptance fixture. No Enki plugins, profile, or runtime.
#[cfg(target_os = "macos")]
fn main() {
    use std::{
        sync::atomic::{AtomicUsize, Ordering},
        time::Duration,
    };
    use tauri::{http::Response, WebviewUrl, WebviewWindowBuilder};

    static STARTED_SLOW: AtomicUsize = AtomicUsize::new(0);
    static RESPONDED_SLOW: AtomicUsize = AtomicUsize::new(0);
    const HTML: &str = r#"<!doctype html><meta charset=utf-8><title>WebKit fixture</title><script>
(async () => {
  let cancelled = 0;
  for (let batch = 0; batch < 8; batch++) {
    await Promise.all(Array.from({length: 5}, (_, n) => {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 55);
      return fetch(`/slow/${batch}-${n}`, { signal: ctrl.signal }).then(
        () => { throw Error('expected cancellation'); },
        e => { if (e.name !== 'AbortError') throw e; cancelled++; },
      );
    }));
    await new Promise(resolve => setTimeout(resolve, 180));
    if (await (await fetch(`/fast/${batch}`)).text() !== 'alive') throw Error('unexpected fast response');
  }
  await fetch(`/done/${cancelled}`);
})().catch(() => void fetch('/failed'));
</script>"#;
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol("scheme-fixture", |ctx, req, responder| {
            let path = req.uri().path();
            let body = if path == "/" {
                ("text/html", HTML)
            } else if path.starts_with("/slow/") {
                STARTED_SLOW.fetch_add(1, Ordering::Relaxed);
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(170));
                    responder.respond(Response::new("slow".as_bytes()));
                    RESPONDED_SLOW.fetch_add(1, Ordering::Relaxed);
                });
                return;
            } else if path.starts_with("/done/") || path == "/failed" {
                let ok = path == "/done/40"
                    && STARTED_SLOW.load(Ordering::Relaxed) >= 25
                    && RESPONDED_SLOW.load(Ordering::Relaxed) >= 25;
                println!(
                    "webkit cancel: started={} replied={} ok={ok}",
                    STARTED_SLOW.load(Ordering::Relaxed),
                    RESPONDED_SLOW.load(Ordering::Relaxed)
                );
                ctx.app_handle().exit(if ok { 0 } else { 1 });
                return;
            } else {
                ("text/plain", "alive")
            };
            responder.respond(
                Response::builder()
                    .header("Content-Type", body.0)
                    .body(body.1.as_bytes())
                    .unwrap(),
            );
        })
        .setup(|app| {
            WebviewWindowBuilder::new(
                app,
                "webkit-fixture",
                WebviewUrl::External("scheme-fixture://localhost/".parse()?),
            )
            .title("Enki WebKit regression fixture")
            .incognito(true)
            .visible(false)
            .build()?;
            let app = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(12));
                app.exit(2);
            });
            Ok(())
        })
        .run(context)
        .expect("fixture runtime");
}

#[cfg(not(target_os = "macos"))]
fn main() {}
