use std::{env, process::Command};

fn main() {
    for path in [
        "prepare.mjs",
        "worker.mjs",
        "src",
        "../../sdk/rust/resident",
        "Cargo.toml",
        "Cargo.lock",
        "../../bin/wharfie",
        "../../src",
        "../../sdk/rust/Cargo.toml",
        "../../sdk/rust/src",
        "../../package.json",
        "../../package-lock.json",
        "../../.nvmrc",
    ] {
        println!("cargo:rerun-if-changed={path}");
    }
    println!("cargo:rerun-if-env-changed=NODE");
    println!("cargo:rerun-if-env-changed=WHARFIE_APP_DIR");
    println!("cargo:rustc-check-cfg=cfg(wharfie_app, values(any()))");
    let app = env::var_os("WHARFIE_APP_DIR").unwrap_or_else(|| "../../examples/steady-file".into());
    let app = std::fs::canonicalize(app).expect("resolve WHARFIE_APP_DIR");
    println!("cargo:rerun-if-changed={}", app.display());
    assert_eq!(
        env::var("HOST"),
        env::var("TARGET"),
        "build on the target host"
    );
    let node = env::var_os("NODE").unwrap_or_else(|| "node".into());
    let status = Command::new(node)
        .arg("prepare.mjs")
        .arg(app)
        .status()
        .expect("run the Node builder with the version pinned by .nvmrc");
    assert!(status.success(), "application bundle preparation failed");
}
