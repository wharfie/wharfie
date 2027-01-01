//! Two calendars of one worker. Each run fails while a file named after its
//! schedule exists, as if what it reads had gone away.
use std::{env, process::ExitCode};

use wharfie_app::{ActivityError, App, Context};

fn refresh(name: String, _: &Context) -> Result<String, ActivityError> {
    // An activity starts in a private directory below the data root.
    let scratch = env::current_dir().map_err(|_| ActivityError::new("io", "No directory."))?;
    let root = scratch.ancestors().nth(3);
    if root.is_some_and(|root| root.join(format!("{name}.broken")).exists()) {
        return Err(ActivityError::new("upstream-gone", "secret-host is down."));
    }
    Ok(name)
}

fn main() -> ExitCode {
    let app = App::new().activity("refresh", refresh);
    wharfie_resident::run(app, include_str!("wharfie.app.json"))
}
