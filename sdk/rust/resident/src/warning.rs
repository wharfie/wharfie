//! Lines for the operator on stderr. That can be a pipe that nobody reads, so
//! only a thread of its own waits for it, and never the resident.
use std::{
    fmt,
    io::{self, Write},
    sync::{
        OnceLock,
        mpsc::{self, SyncSender},
    },
    thread,
    time::Duration,
};

enum Message {
    Line(String),
    Flush(mpsc::Sender<()>),
}

static WRITER: OnceLock<Option<SyncSender<Message>>> = OnceLock::new();

fn start() -> Option<SyncSender<Message>> {
    let (sender, messages) = mpsc::sync_channel(64);
    let write = move || {
        for message in messages {
            match message {
                Message::Line(line) => _ = writeln!(io::stderr(), "{line}"),
                Message::Flush(done) => _ = done.send(()),
            }
        }
    };
    thread::Builder::new().spawn(write).ok()?;
    Some(sender)
}

/// Write one line, unless 64 others are still waiting for a reader.
pub fn warn(message: fmt::Arguments) {
    if let Some(writer) = WRITER.get_or_init(start) {
        let _ = writer.try_send(Message::Line(message.to_string()));
    }
}

/// Before the process ends, give every line a second to be read.
pub fn flush() {
    if let Some(Some(writer)) = WRITER.get() {
        let (done, flushed) = mpsc::channel();
        if writer.try_send(Message::Flush(done)).is_ok() {
            let _ = flushed.recv_timeout(Duration::from_secs(1));
        }
    }
}
