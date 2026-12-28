use std::process::ExitCode;

use serde::{Deserialize, Serialize};
use wharfie_app::{ActivityError, App, Context};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Input {
    words: Vec<String>,
}

fn count(input: Input, ctx: &Context) -> Result<usize, ActivityError> {
    ctx.checkpoint()?;
    Ok(input.words.len())
}

fn main() -> ExitCode {
    let app = App::new()
        .cli(|args| println!("{}", args.len()))
        .mapper(|args| {
            let words = args.into_iter().map(|word| word.into_string());
            let words = words.collect::<Result<_, _>>();
            words
                .map(|words| Input { words })
                .map_err(|_| ActivityError::new("invalid-arguments", "Expected UTF-8."))
        })
        .activity("count", count);
    wharfie_resident::run(app, include_str!("app.json"))
}
