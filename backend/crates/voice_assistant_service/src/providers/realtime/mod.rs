//! Speech-to-speech providers: the WebSocket the relay opens to the model for one session.

mod grid;

pub use grid::connect;

pub type Upstream = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;
