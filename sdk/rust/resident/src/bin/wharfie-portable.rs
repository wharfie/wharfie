use std::process::ExitCode;

fn main() -> ExitCode {
    #[cfg(target_os = "linux")]
    return wharfie_resident::portable::main();
    #[cfg(not(target_os = "linux"))]
    ExitCode::from(5)
}
