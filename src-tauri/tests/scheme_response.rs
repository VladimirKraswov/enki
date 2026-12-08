#![cfg(target_os = "macos")]

use std::{path::Path, process::Command};

#[test]
fn webkit_callback_exception_stays_inside_objective_c() {
    let dir = tempfile::tempdir().unwrap();
    let binary = dir.path().join("scheme-response");
    let status = Command::new("clang")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")))
        .args([
            "-fobjc-arc",
            "-fobjc-exceptions",
            "-framework",
            "WebKit",
            "-framework",
            "Foundation",
            "tests/fixtures/scheme_response.m",
            "vendor/wry/src/wkwebview/class/url_scheme_response.m",
            "-o",
        ])
        .arg(&binary)
        .status()
        .unwrap();
    assert!(status.success(), "cannot build scheme response fixture");
    assert!(Command::new(binary).status().unwrap().success());
}
