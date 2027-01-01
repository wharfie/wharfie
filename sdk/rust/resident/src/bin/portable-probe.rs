use std::process::ExitCode;

fn main() -> ExitCode {
    #[cfg(all(target_os = "linux", debug_assertions))]
    return wharfie_resident::portable::probe();
    #[cfg(not(all(target_os = "linux", debug_assertions)))]
    ExitCode::FAILURE
}
