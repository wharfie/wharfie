//! `POST /hooks/<id>` over loopback HTTP or over HTTPS, one request for each
//! connection. This side authenticates a request and reads its JSON. It never
//! touches the ledger: the coordinator admits the delivery and answers with
//! what it committed.
//!
//! The settings, limits and answers are those of `workflow-webhook-server.js`.
use crate::{ledger::normalize_payload, triggers::Webhook};
use anyhow::{Context, Result, anyhow, bail, ensure};
use rustix::event::{PollFd, PollFlags, poll};
use rustls::{
    ServerConfig, ServerConnection, StreamOwned,
    pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    io::{self, ErrorKind, PipeReader, PipeWriter, Read, Write},
    net::{IpAddr, Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, TcpListener, TcpStream},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError, Sender, TryRecvError},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use wharfie_app::host::decode;

const MAX_CONNECTIONS: usize = 64;
const MAX_HEAD: usize = 8 * 1024;
const MAX_BODY: usize = 64 * 1024;
const HANDSHAKE: Duration = Duration::from_secs(5);
const HEAD: Duration = Duration::from_secs(10);
const REQUEST: Duration = Duration::from_secs(15);
/// How long the coordinator may take to commit before the answer is 503.
const ADMISSION: Duration = Duration::from_secs(10);
const ANSWER: Duration = Duration::from_secs(5);
/// For a client to read an answer, and for a drain to deliver the last ones.
const GRACE: Duration = Duration::from_secs(1);

/// One authenticated request. Dropping `reply` answers it with 503.
pub struct Delivery {
    /// The position of its webhook in the manifest.
    pub webhook: usize,
    pub id: String,
    pub input: Value,
    pub reply: Sender<Answer>,
}

pub enum Answer {
    Started { name: String, run_id: String },
    Conflict,
}

struct Route {
    path: String,
    /// Compare digests, so that no comparison depends on the token's length.
    token: [u8; 32],
    delivery_id_field: Option<String>,
}

/// Where to listen and whom to believe, checked before a worker owns anything.
pub struct Endpoint {
    pub address: SocketAddr,
    tls: Option<Arc<ServerConfig>>,
    routes: Vec<Route>,
}

/// The variable that holds the token of one webhook.
fn token_variable(id: &str) -> String {
    let id = id.to_ascii_uppercase().replace('-', "_");
    format!("WHARFIE_WEBHOOK_TOKEN_{id}")
}

fn is_token(token: &str) -> bool {
    let body = token.trim_end_matches('=');
    token.len() - body.len() <= 2
        && (32..=256).contains(&body.len())
        && body
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._~+/-".contains(&c))
}

fn tls(chain: &str, key: &str) -> Result<ServerConfig> {
    let chain = CertificateDer::pem_file_iter(Path::new(chain))
        .and_then(Iterator::collect::<Result<Vec<_>, _>>)
        .map_err(|error| anyhow!("WHARFIE_WEBHOOK_TLS_CERT_FILE: {error}"))?;
    let key = PrivateKeyDer::from_pem_file(Path::new(key))
        .map_err(|error| anyhow!("WHARFIE_WEBHOOK_TLS_KEY_FILE: {error}"))?;
    ServerConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(chain, key)
        .context("the webhook certificate and key can't be used together")
}

impl Endpoint {
    /// Read the listener's settings. There is no listener without both a
    /// declared webhook and a port.
    pub fn configure(
        webhooks: &[Webhook],
        variable: impl Fn(&str) -> Result<Option<String>>,
    ) -> Result<Option<Self>> {
        if webhooks.is_empty() {
            return Ok(None);
        }
        let Some(port) = variable("WHARFIE_WEBHOOK_PORT")? else {
            return Ok(None);
        };
        let number = port.parse::<u16>().ok();
        let port = number
            .filter(|number| *number > 0 && number.to_string() == port)
            .context("WHARFIE_WEBHOOK_PORT must be an integer from 1 to 65535")?;
        let host: IpAddr = match variable("WHARFIE_WEBHOOK_HOST")? {
            Some(host) => host
                .parse()
                .context("WHARFIE_WEBHOOK_HOST must be an IP address")?,
            None => Ipv4Addr::LOCALHOST.into(),
        };
        let tls = match (
            variable("WHARFIE_WEBHOOK_TLS_CERT_FILE")?,
            variable("WHARFIE_WEBHOOK_TLS_KEY_FILE")?,
        ) {
            (Some(chain), Some(key)) => Some(Arc::new(tls(&chain, &key)?)),
            (None, None) => {
                ensure!(
                    host == Ipv4Addr::LOCALHOST || host == Ipv6Addr::LOCALHOST,
                    "webhooks on {host} need WHARFIE_WEBHOOK_TLS_CERT_FILE and \
                     WHARFIE_WEBHOOK_TLS_KEY_FILE; without them, use 127.0.0.1 or ::1"
                );
                None
            }
            _ => bail!(
                "set both WHARFIE_WEBHOOK_TLS_CERT_FILE and WHARFIE_WEBHOOK_TLS_KEY_FILE, or neither"
            ),
        };
        let routes = webhooks.iter().map(|webhook| {
            let name = token_variable(&webhook.id);
            let token = variable(&name)?.filter(|token| is_token(token));
            let token = token.with_context(|| {
                format!("set {name} to a bearer token of at least 32 characters")
            })?;
            Ok(Route {
                path: format!("/hooks/{}", webhook.id),
                token: Sha256::digest(token).into(),
                delivery_id_field: webhook.delivery_id_field.clone(),
            })
        });
        Ok(Some(Self {
            address: (host, port).into(),
            tls,
            routes: routes.collect::<Result<_>>()?,
        }))
    }

    pub fn bind(&self) -> io::Result<TcpListener> {
        let listener = TcpListener::bind(self.address)?;
        // A connection can be gone by the time that it is accepted.
        listener.set_nonblocking(true)?;
        Ok(listener)
    }

    pub fn serve(self, listener: TcpListener) -> Result<Listener> {
        let (sender, deliveries) = mpsc::channel();
        let (stopped, stop) = io::pipe()?;
        let open = Arc::new(AtomicUsize::new(0));
        let connections = open.clone();
        let accept = thread::Builder::new()
            .name("webhooks".into())
            .spawn(move || accept(Arc::new(self), &listener, &stopped, &sender, &connections))?;
        Ok(Listener {
            accepting: Some((stop, accept, deliveries)),
            open,
        })
    }
}

/// A listener that the coordinator owns. Dropping it closes the port.
pub struct Listener {
    accepting: Option<(PipeWriter, JoinHandle<()>, Receiver<Delivery>)>,
    open: Arc<AtomicUsize>,
}

impl Listener {
    pub fn try_next(&self) -> Result<Option<Delivery>> {
        let Some((_, _, deliveries)) = &self.accepting else {
            return Ok(None);
        };
        match deliveries.try_recv() {
            Ok(delivery) => Ok(Some(delivery)),
            Err(TryRecvError::Empty) => Ok(None),
            Err(TryRecvError::Disconnected) => bail!("the webhook listener stopped"),
        }
    }

    pub fn wait(&self, limit: Duration) -> Option<Delivery> {
        if let Some((_, _, deliveries)) = &self.accepting {
            match deliveries.recv_timeout(limit) {
                Ok(delivery) => return Some(delivery),
                Err(RecvTimeoutError::Timeout) => return None,
                // The next turn reports this.
                Err(RecvTimeoutError::Disconnected) => {}
            }
        }
        thread::sleep(limit);
        None
    }

    /// Release the port at once. Requests that nobody has admitted get 503.
    pub fn close(&mut self) {
        if let Some((stop, accept, deliveries)) = self.accepting.take() {
            drop((stop, deliveries));
            let _ = accept.join();
        }
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.close();
        // An answer may tell of a run that is already committed.
        let started = Instant::now();
        while self.open.load(Ordering::Acquire) > 0 && started.elapsed() < GRACE {
            thread::sleep(Duration::from_millis(10));
        }
    }
}

/// One of the connections that may be open at a time.
struct Slot(Arc<AtomicUsize>);

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Release);
    }
}

fn accept(
    endpoint: Arc<Endpoint>,
    listener: &TcpListener,
    stopped: &PipeReader,
    deliveries: &Sender<Delivery>,
    open: &Arc<AtomicUsize>,
) {
    loop {
        let mut ready = [
            PollFd::new(listener, PollFlags::IN),
            PollFd::new(stopped, PollFlags::IN),
        ];
        match poll(&mut ready, None) {
            Err(rustix::io::Errno::INTR) => continue,
            Err(_) => return,
            Ok(_) => {}
        }
        // The other end is closed, not written to.
        if !ready[1].revents().is_empty() {
            return;
        }
        let socket = match listener.accept() {
            Ok((socket, _)) => socket,
            Err(error) => {
                let gone = [
                    ErrorKind::WouldBlock,
                    ErrorKind::Interrupted,
                    ErrorKind::ConnectionAborted,
                ];
                if !gone.contains(&error.kind()) {
                    // Probably out of descriptors. Others will be closed soon.
                    thread::sleep(Duration::from_millis(100));
                }
                continue;
            }
        };
        // Only this thread adds connections.
        if open.fetch_add(1, Ordering::Acquire) >= MAX_CONNECTIONS {
            open.fetch_sub(1, Ordering::Release);
            continue;
        }
        let slot = Slot(open.clone());
        let endpoint = endpoint.clone();
        let deliveries = deliveries.clone();
        // Without a thread, the connection closes and the sender tries again.
        let _ = thread::Builder::new()
            .name("webhook".into())
            .spawn(move || {
                let _slot = slot;
                // Whoever closed the connection doesn't wait for an answer.
                let _ = connection(&endpoint, socket, &deliveries);
            });
    }
}

/// A socket on which no operation outlasts the deadline, however slowly the
/// other side sends or reads.
struct Timed {
    socket: TcpStream,
    deadline: Instant,
}

impl Timed {
    fn remaining(&self) -> io::Result<Option<Duration>> {
        let remaining = self.deadline.checked_duration_since(Instant::now());
        match remaining.filter(|time| !time.is_zero()) {
            // Less than a microsecond would mean no limit at all.
            Some(time) => Ok(Some(time.max(Duration::from_millis(1)))),
            None => Err(ErrorKind::TimedOut.into()),
        }
    }
}

impl Read for Timed {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.socket.set_read_timeout(self.remaining()?)?;
        self.socket.read(buffer)
    }
}

impl Write for Timed {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.socket.set_write_timeout(self.remaining()?)?;
        self.socket.write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.socket.flush()
    }
}

trait Transport: Read + Write {
    fn socket(&mut self) -> &mut Timed;

    /// Say that nothing follows.
    fn finish(&mut self) -> io::Result<()> {
        self.flush()
    }
}

impl Transport for Timed {
    fn socket(&mut self) -> &mut Timed {
        self
    }
}

impl Transport for StreamOwned<ServerConnection, Timed> {
    fn socket(&mut self) -> &mut Timed {
        &mut self.sock
    }

    fn finish(&mut self) -> io::Result<()> {
        self.conn.send_close_notify();
        self.flush()
    }
}

fn connection(
    endpoint: &Endpoint,
    socket: TcpStream,
    deliveries: &Sender<Delivery>,
) -> io::Result<()> {
    // macOS passes the listener's mode on.
    socket.set_nonblocking(false)?;
    socket.set_nodelay(true)?;
    let mut socket = Timed {
        socket,
        deadline: Instant::now() + HANDSHAKE,
    };
    let Some(config) = &endpoint.tls else {
        return answer(endpoint, &mut socket, deliveries);
    };
    let mut session = ServerConnection::new(config.clone()).map_err(io::Error::other)?;
    while session.is_handshaking() {
        session.complete_io(&mut socket)?;
    }
    answer(endpoint, &mut StreamOwned::new(session, socket), deliveries)
}

/// An HTTP status other than 202.
#[derive(Debug, PartialEq)]
struct Refusal(u16);

fn answer(
    endpoint: &Endpoint,
    stream: &mut impl Transport,
    deliveries: &Sender<Delivery>,
) -> io::Result<()> {
    let outcome = exchange(endpoint, stream, deliveries);
    let (status, headers, body) = match outcome {
        Ok(body) => (202, "Content-Type: application/json\r\n", body.to_string()),
        Err(Refusal(status)) => {
            let headers = match status {
                401 => "WWW-Authenticate: Bearer\r\n",
                405 => "Allow: POST\r\n",
                _ => "",
            };
            (status, headers, String::new())
        }
    };
    let reason = match status {
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        409 => "Conflict",
        413 => "Content Too Large",
        415 => "Unsupported Media Type",
        417 => "Expectation Failed",
        431 => "Request Header Fields Too Large",
        _ => "Service Unavailable",
    };
    let answer = format!(
        "HTTP/1.1 {status} {reason}\r\nConnection: close\r\nCache-Control: no-store\r\n\
         {headers}Content-Length: {}\r\n\r\n{body}",
        body.len()
    );
    stream.socket().deadline = Instant::now() + ANSWER;
    stream.write_all(answer.as_bytes())?;
    stream.finish()?;
    // Closing a socket with unread data resets it, and the client could lose
    // the answer. So read the rest of a refused request for a moment.
    let socket = stream.socket();
    socket.socket.shutdown(Shutdown::Write)?;
    socket.deadline = Instant::now() + GRACE;
    let mut rest = [0; 4096];
    for _ in 0..256 {
        if socket.read(&mut rest)? == 0 {
            break;
        }
    }
    Ok(())
}

/// Read some more of a request.
fn fill(stream: &mut impl Read, buffer: &mut Vec<u8>) -> Result<(), Refusal> {
    let mut chunk = [0; 4096];
    match stream.read(&mut chunk) {
        Ok(0) => Err(Refusal(400)),
        Ok(length) => {
            buffer.extend_from_slice(&chunk[..length]);
            Ok(())
        }
        Err(error) if error.kind() == ErrorKind::Interrupted => Ok(()),
        // A timeout has either name, depending on the platform.
        Err(error) if [ErrorKind::TimedOut, ErrorKind::WouldBlock].contains(&error.kind()) => {
            Err(Refusal(408))
        }
        Err(_) => Err(Refusal(400)),
    }
}

#[derive(Debug, PartialEq)]
enum Framing {
    Length(usize),
    Chunked,
}

struct Head {
    method: String,
    target: String,
    persistent: bool,
    headers: Vec<(String, Vec<u8>)>,
}

impl Head {
    /// Parse a complete head, and return its length too.
    fn parse(bytes: &[u8]) -> Result<Option<(usize, Self)>, Refusal> {
        let mut headers = [httparse::EMPTY_HEADER; 64];
        let mut request = httparse::Request::new(&mut headers);
        let length = match request.parse(bytes) {
            Ok(httparse::Status::Complete(length)) if length <= MAX_HEAD => length,
            Ok(httparse::Status::Partial) if bytes.len() < MAX_HEAD => return Ok(None),
            Ok(_) | Err(httparse::Error::TooManyHeaders) => return Err(Refusal(431)),
            Err(_) => return Err(Refusal(400)),
        };
        let headers = request.headers.iter();
        Ok(Some((
            length,
            Self {
                method: request.method.unwrap_or_default().into(),
                target: request.path.unwrap_or_default().into(),
                persistent: request.version == Some(1),
                headers: headers
                    .map(|header| (header.name.to_ascii_lowercase(), header.value.to_vec()))
                    .collect(),
            },
        )))
    }

    /// The value of a header that must not be repeated.
    fn only(&self, name: &str, status: u16) -> Result<Option<&[u8]>, Refusal> {
        let mut values = self.headers.iter().filter(|(header, _)| header == name);
        let value = values.next().map(|(_, value)| value.as_slice());
        match values.next() {
            Some(_) => Err(Refusal(status)),
            None => Ok(value),
        }
    }

    /// Where the body ends. Two parsers could disagree about anything else.
    fn framing(&self) -> Result<Framing, Refusal> {
        let length = self.only("content-length", 400)?;
        match (self.only("transfer-encoding", 400)?, length) {
            (None, None) => Ok(Framing::Length(0)),
            (None, Some(length)) => {
                let digits = !length.is_empty() && length.iter().all(u8::is_ascii_digit);
                let length = std::str::from_utf8(length).ok().filter(|_| digits);
                let length = length.ok_or(Refusal(400))?;
                // More digits than fit are too much as well.
                Ok(Framing::Length(length.parse().unwrap_or(usize::MAX)))
            }
            (Some(encoding), None)
                if self.persistent && encoding.eq_ignore_ascii_case(b"chunked") =>
            {
                Ok(Framing::Chunked)
            }
            _ => Err(Refusal(400)),
        }
    }

    fn is_json(&self) -> Result<bool, Refusal> {
        let kind = self.only("content-type", 415)?.unwrap_or_default();
        let kind = String::from_utf8_lossy(kind).to_ascii_lowercase();
        let mut parts = kind.split(';').map(str::trim);
        let encoded = self.only("content-encoding", 415)?;
        Ok(parts.next() == Some("application/json")
            && parts
                .next()
                .is_none_or(|charset| charset == "charset=utf-8")
            && parts.next().is_none()
            && encoded.unwrap_or_default().is_empty())
    }
}

/// Read a body whose beginning may be in `buffer` already.
fn read_body(
    stream: &mut impl Read,
    mut buffer: Vec<u8>,
    framing: Framing,
) -> Result<Vec<u8>, Refusal> {
    if let Framing::Length(length) = framing {
        while buffer.len() < length {
            fill(stream, &mut buffer)?;
        }
        buffer.truncate(length);
        return Ok(buffer);
    }
    let mut body = Vec::new();
    loop {
        let (start, size) = match httparse::parse_chunk_size(&buffer) {
            Ok(httparse::Status::Complete(chunk)) => chunk,
            Ok(httparse::Status::Partial) if buffer.len() < 1024 => {
                fill(stream, &mut buffer)?;
                continue;
            }
            _ => return Err(Refusal(400)),
        };
        if size > (MAX_BODY - body.len()) as u64 {
            return Err(Refusal(413));
        }
        buffer.drain(..start);
        if size == 0 {
            // Trailers are allowed, and ignored. An empty line ends them.
            while !buffer.starts_with(b"\r\n") && !buffer.windows(4).any(|end| end == b"\r\n\r\n") {
                if buffer.len() > MAX_HEAD {
                    return Err(Refusal(431));
                }
                fill(stream, &mut buffer)?;
            }
            return Ok(body);
        }
        let size = size as usize;
        while buffer.len() < size + 2 {
            fill(stream, &mut buffer)?;
        }
        if &buffer[size..size + 2] != b"\r\n" {
            return Err(Refusal(400));
        }
        body.extend_from_slice(&buffer[..size]);
        buffer.drain(..size + 2);
    }
}

fn parse_input(body: &[u8]) -> Option<Value> {
    // JavaScript's decoder drops a byte order mark.
    let mut input = decode(body.strip_prefix(b"\xef\xbb\xbf").unwrap_or(body))?;
    normalize_payload(&mut input).ok()?;
    Some(input)
}

/// Read one request, have it admitted and return the body of its answer.
fn exchange(
    endpoint: &Endpoint,
    stream: &mut impl Transport,
    deliveries: &Sender<Delivery>,
) -> Result<Value, Refusal> {
    let started = Instant::now();
    stream.socket().deadline = started + HEAD;
    let mut buffer = Vec::new();
    let (length, head) = loop {
        fill(stream, &mut buffer)?;
        if let Some(head) = Head::parse(&buffer)? {
            break head;
        }
    };
    stream.socket().deadline = started + REQUEST;
    let framing = head.framing()?;
    if head.only("host", 400)?.is_none() && head.persistent {
        return Err(Refusal(400));
    }
    let mut routes = endpoint.routes.iter().enumerate();
    let route = routes.find(|(_, route)| route.path == head.target);
    let (webhook, route) = route.ok_or(Refusal(404))?;
    if head.method != "POST" {
        return Err(Refusal(405));
    }
    let credentials = head.only("authorization", 401)?.unwrap_or_default();
    let (scheme, token) = credentials.split_at(credentials.len().min(7));
    let correct = Sha256::digest(token).as_slice().ct_eq(&route.token);
    if !scheme.eq_ignore_ascii_case(b"bearer ") || !bool::from(correct) {
        return Err(Refusal(401));
    }
    if !head.is_json()? {
        return Err(Refusal(415));
    }
    if matches!(framing, Framing::Length(length) if length > MAX_BODY) {
        return Err(Refusal(413));
    }
    if let Some(expected) = head.only("expect", 417)?.filter(|_| head.persistent) {
        if !expected.eq_ignore_ascii_case(b"100-continue") {
            return Err(Refusal(417));
        }
        let go_on = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
        go_on.and_then(|()| stream.flush()).or(Err(Refusal(400)))?;
    }
    let body = read_body(stream, buffer.split_off(length), framing)?;
    let input = parse_input(&body).ok_or(Refusal(400))?;
    let id = match &route.delivery_id_field {
        Some(field) => input.get(field).and_then(Value::as_str),
        None => head
            .only("idempotency-key", 400)?
            .and_then(|key| std::str::from_utf8(key).ok()),
    };
    let id =
        id.filter(|id| (1..=256).contains(&id.len()) && id.bytes().all(|c| c.is_ascii_graphic()));
    let id = id.ok_or(Refusal(400))?.to_owned();
    let (reply, admitted) = mpsc::channel();
    let delivery = Delivery {
        webhook,
        id,
        input,
        reply,
    };
    // Without an answer nobody knows if the run was committed. The sender can
    // repeat the delivery to find out.
    deliveries.send(delivery).or(Err(Refusal(503)))?;
    match admitted.recv_timeout(ADMISSION) {
        Ok(Answer::Started { name, run_id }) => Ok(json!({"runId": run_id, "name": name})),
        Ok(Answer::Conflict) => Err(Refusal(409)),
        Err(_) => Err(Refusal(503)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    const TOKEN: &str = "0123456789abcdefghijklmnopqrstuv";

    fn webhooks() -> Vec<Webhook> {
        vec![Webhook {
            id: "on-call".into(),
            workflow: "work".into(),
            delivery_id_field: None,
        }]
    }

    fn configure(changes: &[(&str, &str)]) -> Result<Option<Endpoint>> {
        let mut variables = BTreeMap::from([
            ("WHARFIE_WEBHOOK_PORT", "8443"),
            ("WHARFIE_WEBHOOK_TOKEN_ON_CALL", TOKEN),
        ]);
        variables.extend(changes.iter().copied());
        Endpoint::configure(&webhooks(), |name| {
            let value = variables.get(name).filter(|value| !value.is_empty());
            Ok(value.map(|value| (*value).to_owned()))
        })
    }

    #[test]
    fn nothing_listens_unless_it_is_enabled_and_safe() -> Result<()> {
        let endpoint = configure(&[])?.context("expected an endpoint")?;
        assert_eq!(endpoint.address, "127.0.0.1:8443".parse()?);
        assert!(configure(&[("WHARFIE_WEBHOOK_PORT", "")])?.is_none());
        assert!(Endpoint::configure(&[], |_| Ok(Some("1".into())))?.is_none());
        let loopback = configure(&[("WHARFIE_WEBHOOK_HOST", "::1")])?;
        assert_eq!(loopback.context("::1")?.address, "[::1]:8443".parse()?);

        let long = "x".repeat(257);
        for (name, value, reason) in [
            ("WHARFIE_WEBHOOK_PORT", "0", "from 1 to 65535"),
            ("WHARFIE_WEBHOOK_PORT", "65536", "from 1 to 65535"),
            ("WHARFIE_WEBHOOK_PORT", "http", "from 1 to 65535"),
            ("WHARFIE_WEBHOOK_PORT", "+8443", "from 1 to 65535"),
            ("WHARFIE_WEBHOOK_PORT", "08443", "from 1 to 65535"),
            ("WHARFIE_WEBHOOK_HOST", "localhost", "an IP address"),
            (
                "WHARFIE_WEBHOOK_HOST",
                "0.0.0.0",
                "need WHARFIE_WEBHOOK_TLS",
            ),
            ("WHARFIE_WEBHOOK_HOST", "::", "need WHARFIE_WEBHOOK_TLS"),
            (
                "WHARFIE_WEBHOOK_HOST",
                "::ffff:127.0.0.1",
                "need WHARFIE_WEBHOOK_TLS",
            ),
            (
                "WHARFIE_WEBHOOK_HOST",
                "127.0.0.2",
                "need WHARFIE_WEBHOOK_TLS",
            ),
            ("WHARFIE_WEBHOOK_TLS_CERT_FILE", "/cert", "set both"),
            ("WHARFIE_WEBHOOK_TLS_KEY_FILE", "/key", "set both"),
            ("WHARFIE_WEBHOOK_TOKEN_ON_CALL", "", "bearer token"),
            ("WHARFIE_WEBHOOK_TOKEN_ON_CALL", &TOKEN[1..], "bearer token"),
            ("WHARFIE_WEBHOOK_TOKEN_ON_CALL", &long, "bearer token"),
            (
                "WHARFIE_WEBHOOK_TOKEN_ON_CALL",
                "0123456789abcdefghijklmnopqrstu v",
                "bearer token",
            ),
        ] {
            let error = configure(&[(name, value)]).err();
            let error = error.unwrap_or_else(|| panic!("accepted {name}={value}"));
            let error = format!("{error:#}");
            assert!(error.contains(reason), "{name}={value}: {error}");
            assert!(!error.contains(TOKEN) && !error.contains(&long));
        }
        Ok(())
    }

    fn framing(head: &str) -> Result<Framing, Refusal> {
        let (_, head) = Head::parse(head.as_bytes())?.expect("a complete head");
        head.framing()
    }

    #[test]
    fn a_body_has_one_unambiguous_end() {
        let head = |headers: &str| format!("POST / HTTP/1.1\r\n{headers}\r\n");
        let of = |headers: &str| framing(&head(headers));
        assert_eq!(of(""), Ok(Framing::Length(0)));
        assert_eq!(of("Content-Length: 12\r\n"), Ok(Framing::Length(12)));
        assert_eq!(of("Transfer-Encoding: Chunked\r\n"), Ok(Framing::Chunked));
        for headers in [
            "Content-Length: 1\r\nContent-Length: 1\r\n",
            "Content-Length: 1, 1\r\n",
            "Content-Length: +1\r\n",
            "Content-Length: \r\n",
            "Content-Length: 1\r\nTransfer-Encoding: chunked\r\n",
            "Transfer-Encoding: gzip, chunked\r\n",
            "Transfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n",
        ] {
            assert_eq!(of(headers), Err(Refusal(400)), "{headers}");
        }
        // Only HTTP/1.1 has chunks.
        let old = "POST / HTTP/1.0\r\nTransfer-Encoding: chunked\r\n\r\n";
        assert_eq!(framing(old), Err(Refusal(400)));
        let folded = head("A: b\r\n c\r\n");
        assert!(Head::parse(folded.as_bytes()).is_err());
    }

    #[test]
    fn a_chunked_body_is_the_same_however_it_arrives() {
        /// Return at most this many bytes at a time.
        struct Slow<'a>(&'a [u8], usize);
        impl Read for Slow<'_> {
            fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
                let length = self.1.min(buffer.len());
                self.0.read(&mut buffer[..length])
            }
        }
        let read = |text: &str, step| {
            read_body(&mut Slow(text.as_bytes(), step), vec![], Framing::Chunked)
        };
        for step in [1, 2, 3, 7, 4096] {
            for end in ["\r\n", "Trailer: 1\r\n\r\n"] {
                let text = format!("4\r\n{{\"a\"\r\n3;x=y\r\n:1}}\r\n0\r\n{end}");
                assert_eq!(read(&text, step).unwrap(), b"{\"a\":1}", "{step} {end:?}");
            }
            for (text, status) in [
                ("", 400),
                ("4\r\n{\"a", 400),
                ("2\r\n{}x\r\n0\r\n\r\n", 400),
                ("2\r\n{}\r\n0\r\n", 400),
                ("-2\r\n{}\r\n0\r\n\r\n", 400),
                ("fffffffffffffffff\r\n", 400),
                ("ffffffffffffffff\r\n", 413),
                ("10001\r\n", 413),
            ] {
                assert_eq!(read(text, step), Err(Refusal(status)), "{step} {text:?}");
            }
        }
        let limit = "a".repeat(MAX_BODY);
        let whole = format!("10000\r\n{limit}\r\n0\r\n\r\n");
        assert_eq!(read(&whole, 4096).unwrap().len(), MAX_BODY);
        let more = format!("10000\r\n{limit}\r\n1\r\na\r\n0\r\n\r\n");
        assert_eq!(read(&more, 4096), Err(Refusal(413)));
    }

    #[test]
    fn an_input_is_json_that_the_ledger_keeps_unchanged() {
        assert_eq!(
            parse_input(b"\xef\xbb\xbf{\"a\":1.0}"),
            Some(json!({"a": 1}))
        );
        let nested = |depth| format!("{}{}", "[".repeat(depth), "]".repeat(depth));
        assert!(parse_input(nested(64).as_bytes()).is_some());
        for text in [
            "",
            "{",
            "{}{}",
            r#"{"id":"a","id":"b"}"#,
            "-0",
            "1e400",
            "9007199254740993",
            "NaN",
            &nested(65),
            &nested(200),
        ] {
            assert_eq!(parse_input(text.as_bytes()), None, "{text}");
        }
        assert_eq!(parse_input(b"\"\xff\""), None);
    }
}
