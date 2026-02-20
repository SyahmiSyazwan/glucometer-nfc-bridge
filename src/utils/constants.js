/**
 * App constants for Glucometer NFC Bridge
 */

// ─── Colors ──────────────────────────────────────────────────────────
export const COLORS = {
  primary: '#1565C0',      // App primary blue
  primaryDark: '#0D47A1',
  primaryLight: '#42A5F5',
  accent: '#FF6F00',
  success: '#2E7D32',
  warning: '#F57F17',
  error: '#C62828',
  background: '#F5F5F5',
  surface: '#FFFFFF',
  textPrimary: '#212121',
  textSecondary: '#757575',
};

// ─── Bridge Configuration ────────────────────────────────────────────
export const BRIDGE_PORT = 48200;
export const APP_VERSION = '1.0.0';

// ─── GlucoNavii NFC Specs ────────────────────────────────────────────
export const GLUCONAVII = {
  NAME: 'SD Biosensor GlucoNavii NFC',
  PROTOCOL: 'FeliCa Lite-S (NFC-F / ISO 18092)',
  NDEF_MIME: 'application/sdbi',
  MAX_READINGS: 500,
  GLUCOSE_RANGE: { min: 10, max: 600 },
  GLUCOSE_UNIT: 'mg/dL',

  // FeliCa service codes (little-endian)
  // FeliCa Lite uses simplified services
  FELICA_SERVICE_CODE_RO: 0x000B,   // Read-Only
  FELICA_SERVICE_CODE_RW: 0x0009,   // Read-Write

  // SD Biosensor typically uses system code 0x88B4 or 0x8FC1
  // If unknown, use wildcard 0xFFFF for poll
  POSSIBLE_SYSTEM_CODES: [0x88B4, 0x8FC1, 0xFFFF],

  // Maximum blocks in FeliCa Lite-S
  MAX_BLOCKS_LITE_S: 14,      // Blocks 0–13 in FeliCa Lite-S
  MAX_BLOCKS_STANDARD: 64,    // Try more blocks for standard FeliCa
  BLOCK_SIZE: 16,              // 16 bytes per block
};

// ─── Glucose Classification ──────────────────────────────────────────
export const THRESHOLDS = {
  hypo: 70,   // Below this = Hypoglycemia
  hyper: 180, // Above this = Hyperglycemia
};

/**
 * Classify glucose reading
 * @param {number} valueMgDl - Glucose value in mg/dL
 * @returns {string} Classification label
 */
export function classifyGlucoseReading(valueMgDl) {
  if (valueMgDl < THRESHOLDS.hypo) return 'Low';
  if (valueMgDl > THRESHOLDS.hyper) return 'High';
  return 'Normal';
}

/**
 * Get color for classification
 * @param {string} classification
 * @returns {string} hex color
 */
export function getClassificationColor(classification) {
  switch (classification) {
    case 'Low':
      return '#F57F17';    // orange
    case 'High':
      return '#C62828';    // red
    case 'Normal':
    default:
      return '#2E7D32';    // green
  }
}

/**
 * Convert mg/dL to mmol/L
 */
export function mgdlToMmol(mgdl) {
  return Math.round((mgdl / 18.0182) * 10) / 10;
}

/**
 * Format date/time for display
 * @param {Date} date
 * @returns {string}
 */
export function formatTimestamp(date) {
  if (!date) return '—';
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n) => n.toString().padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}`;
}

/**
 * Convert byte array to hex string
 * @param {number[]} bytes
 * @returns {string}
 */
export function bytesToHex(bytes) {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(' ');
}
