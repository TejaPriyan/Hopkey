// All tunables in one place. Pure constants only (no env access) so tests can import this in Node.
export const APP_NAME = 'HOPKEY';

// ---- Mode A (online code) ----
export const PEER_PREFIX = 'hopkey1'; // PeerJS id = `${PEER_PREFIX}-${code}`. Change it to isolate your deployment.
export const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // no 0/1/I/L/O
export const CODE_LENGTH = 6;
export const CODE_TTL_MS = 10 * 60 * 1000; // unclaimed codes expire
export const CONNECT_TIMEOUT_MS = 30_000; // generous window for cross-country TURN & strict NAT negotiation
export const MAX_PIN_ATTEMPTS = 5;
export const MAX_RECEIVERS = 5;

// High-speed Mode A streaming & parallel channel parameters
export const CHUNK_SIZE = 64 * 1024; // 64 KB default SCTP payload (4x larger than legacy 16 KB, universally supported)
export const MAX_CHUNK_SIZE = 128 * 1024; // up to 128 KB when both peers negotiate >= 256 KB SCTP maxMessageSize
export const LEGACY_CHUNK_SIZE = 16 * 1024; // fallback when talking to a Protocol v1 peer
export const READ_BLOCK_SIZE = 2 * 1024 * 1024; // coalesce disk/blob reads into 2 MB super-buffers
export const DISK_FLUSH_BYTES = 2 * 1024 * 1024; // coalesce FileSystemWritableFileStream writes into 2 MB flushes
export const HASH_BLOCK_BYTES = 4 * 1024 * 1024; // 4 MB hardware-accelerated WebCrypto SHA-256 verification & resume blocks
export const BUFFER_HIGH = 4 * 1024 * 1024; // 4 MB in-flight window to saturate high-latency international links
export const BUFFER_LOW = 1 * 1024 * 1024; // resume below 1 MB (bufferedAmountLowThreshold)
export const PARALLEL_LANES = 4; // up to 4 striped WebRTC DataChannels on the same PeerConnection
export const REORDER_WINDOW = 128; // max out-of-order chunks buffered while striping across parallel lanes
export const PROGRESS_THROTTLE_MS = 100; // 10 Hz UI updates (avoids thousands of React re-renders per file)
export const RESUME_GRACE_MS = 2 * 60 * 1000; // keep a dropped transfer resumable for 2 minutes
export const MAX_AUTO_RECONNECTS = 3; // automatic reconnect + resume attempts after a mid-transfer drop

export const WARN_MEMORY_BYTES = 500 * 1024 * 1024; // warn when the browser must hold the whole file in RAM
export const STREAM_TO_DISK_MIN = 64 * 1024 * 1024; // offer "save to folder" above this size

// ---- Limits shared by both modes ----
export const MAX_ITEMS = 20;
export const MAX_TEXT_BYTES = 100_000;
export const MAX_NAME_LEN = 120;
export const MAX_ONLINE_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;

// ---- Mode C (Encrypted Async Drop — cross-timezone zero-knowledge link) ----
export const DROP_ID_LENGTH = 8; // 8 chars from CODE_ALPHABET (~852 billion combinations)
export const DROP_MAX_BYTES = 100 * 1024 * 1024; // 100 MB encrypted drop ceiling
export const DROP_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MB streaming AES-256-GCM frames
export const DROP_EXPIRY_OPTIONS = [1, 6, 24] as const; // hours
export const DROP_DOWNLOAD_OPTIONS = [1, 3, 5, 10] as const; // max downloads (1 = burn after reading)

// ---- Mode B (offline QR) ----
export const QR_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024; // hard cap (compressed + encrypted payload)
export const QR_WARN_PAYLOAD_BYTES = 300 * 1024; // warn: this takes a long time to scan
export const INSTANT_MAX_BYTES = 1024; // single static QR up to this size after compression
export const MAX_INFLATED_BYTES = 64 * 1024 * 1024; // decompression-bomb guard
export const PBKDF2_ITERATIONS = 150_000;
export const FPS_MIN = 2;
export const FPS_MAX = 15;
export const FPS_DEFAULT = 8;
export const FPS_EFFICIENCY = 0.7; // real-world fraction of frames a camera actually decodes

export type Ecc = 'L' | 'M';
export interface QrPreset { id: 'reliable' | 'balanced' | 'fast'; label: string; blockSize: number; ecc: Ecc; hint: string }
export const QR_PRESETS: readonly QrPreset[] = [
  { id: 'reliable', label: 'Reliable', blockSize: 250, ecc: 'M', hint: '~250 B per frame. Best for older phones and bad light.' },
  { id: 'balanced', label: 'Balanced', blockSize: 500, ecc: 'L', hint: '~500 B per frame. A good default.' },
  { id: 'fast', label: 'Fast', blockSize: 800, ecc: 'L', hint: '~800 B per frame. Needs a sharp camera and a big screen.' },
];
