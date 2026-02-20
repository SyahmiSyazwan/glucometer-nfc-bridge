/**
 * HTTP Bridge Server for Glucometer NFC Bridge
 *
 * Runs a lightweight HTTP server on localhost to serve glucose readings
 * to any consuming application (e.g. Chrome on the same Android device).
 *
 * Endpoints:
 *   GET /api/glucometer/ping     → { status: 'ok', version, device: 'GlucoNavii NFC' }
 *   GET /api/glucometer/read     → { success, readings, deviceInfo }
 *
 * Uses react-native-tcp-socket to create a raw TCP server and handle
 * HTTP requests manually (lightweight, no external HTTP server dependency).
 *
 * The web app's NFCService.js calls these endpoints:
 *   - checkBridgeApp() → GET /api/glucometer/ping
 *   - readViaBridge()  → GET /api/glucometer/read
 */

import TcpSocket from 'react-native-tcp-socket';

class HttpBridge {
  /**
   * @param {number} port - Port to listen on (default: 48200)
   * @param {Object} callbacks
   * @param {Function} callbacks.onStart - Called when server starts
   * @param {Function} callbacks.onStop - Called when server stops
   * @param {Function} callbacks.onRequest - Called on each request (method, path)
   * @param {Function} callbacks.getReadings - Returns current readings array
   * @param {Function} callbacks.getDeviceInfo - Returns current device info
   * @param {Function} callbacks.getVersion - Returns app version
   */
  constructor(port, callbacks) {
    this.port = port;
    this.callbacks = callbacks;
    this.server = null;
    this.isRunning = false;
  }

  /**
   * Update callbacks (e.g., when readings change)
   */
  updateCallbacks(newCallbacks) {
    this.callbacks = { ...this.callbacks, ...newCallbacks };
  }

  /**
   * Start the HTTP bridge server
   */
  start() {
    if (this.isRunning) return;

    try {
      this.server = TcpSocket.createServer((socket) => {
        let requestData = '';
        let handled = false;

        // Set a timeout so stale connections don't hang the server
        if (typeof socket.setTimeout === 'function') {
          socket.setTimeout(5000);
          socket.on('timeout', () => {
            try { socket.destroy(); } catch (_) {}
          });
        }

        socket.on('data', (data) => {
          if (handled) return;
          requestData += data.toString();

          // Check if we have a complete HTTP request (ends with double CRLF)
          if (requestData.includes('\r\n\r\n')) {
            handled = true;
            this._handleHttpRequest(socket, requestData);
            requestData = '';
          }
        });

        socket.on('error', (err) => {
          // Client disconnected or network error — clean up
          try { socket.destroy(); } catch (_) {}
        });

        socket.on('close', () => {
          requestData = '';
        });
      });

      this.server.listen(
        { port: this.port, host: '127.0.0.1', reuseAddress: true },
        () => {
          this.isRunning = true;
          this.callbacks?.onStart?.();
        }
      );

      this.server.on('error', (err) => {
        console.warn('HttpBridge server error:', err.message);
        this.isRunning = false;
        // Auto-restart after a brief delay
        setTimeout(() => this.start(), 1000);
      });
    } catch (err) {
      console.warn('HttpBridge start failed:', err.message);
    }
  }

  /**
   * Stop the HTTP bridge server
   */
  stop() {
    if (this.server) {
      try {
        this.server.close();
      } catch (e) {
        // ignore
      }
      this.server = null;
      this.isRunning = false;
      this.callbacks?.onStop?.();
    }
  }

  /**
   * Send an HTTP response and gracefully close the socket.
   * Uses socket.end() to flush the write buffer before closing.
   * Falls back to destroy after a timeout to prevent hanging sockets.
   * @param {Object} socket
   * @param {string} responseStr
   */
  _sendAndClose(socket, responseStr) {
    try {
      socket.end(responseStr);
    } catch (e) {
      try { socket.destroy(); } catch (_) {}
      return;
    }
    // Safety: if socket doesn't close within 3s, force-destroy it
    const safetyTimer = setTimeout(() => {
      try { socket.destroy(); } catch (_) {}
    }, 3000);
    socket.on('close', () => clearTimeout(safetyTimer));
  }

  /**
   * Handle an incoming HTTP request
   * @param {Object} socket - TCP socket
   * @param {string} rawRequest - Raw HTTP request string
   */
  _handleHttpRequest(socket, rawRequest) {
    try {
      // Parse the request line
      const firstLine = rawRequest.split('\r\n')[0];
      const [method, path] = firstLine.split(' ');

      // Notify callback
      this.callbacks?.onRequest?.(method, path);

      // Handle CORS preflight
      if (method === 'OPTIONS') {
        const preflightResponse = this._makeCorsPreflightResponse();
        this._sendAndClose(socket, preflightResponse);
        return;
      }

      // Route the request
      let response;

      if (path === '/api/glucometer/ping') {
        response = this._handlePing();
      } else if (path === '/api/glucometer/read') {
        response = this._handleRead();
      } else {
        response = this._makeResponse(404, {
          error: 'Not Found',
          endpoints: ['/api/glucometer/ping', '/api/glucometer/read'],
        });
      }

      // Send the HTTP response
      this._sendAndClose(socket, response);
    } catch (err) {
      try {
        // Build error response WITHOUT _makeResponse to avoid cascading failures
        const errorBody = JSON.stringify({
          error: 'Internal Server Error',
          message: err.message,
        });
        const errorResponse =
          'HTTP/1.1 500 Internal Server Error\r\n' +
          'Content-Type: application/json\r\n' +
          `Content-Length: ${this._byteLength(errorBody)}\r\n` +
          'Access-Control-Allow-Origin: *\r\n' +
          'Connection: close\r\n' +
          '\r\n' +
          errorBody;
        this._sendAndClose(socket, errorResponse);
      } catch (e) {
        try { socket.destroy(); } catch (_) {}
      }
    }
  }

  /**
   * Handle GET /api/glucometer/ping
   * Returns server status and version
   */
  _handlePing() {
    const version = this.callbacks?.getVersion?.() || '1.0.0';
    return this._makeResponse(200, {
      status: 'ok',
      version,
      device: 'SD Biosensor GlucoNavii NFC',
      app: 'Glucometer NFC Bridge',
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Handle GET /api/glucometer/read
   * Returns glucose readings from the last NFC scan
   */
  _handleRead() {
    const readings = this.callbacks?.getReadings?.() || [];
    const deviceInfo = this.callbacks?.getDeviceInfo?.() || null;

    if (!readings || readings.length === 0) {
      return this._makeResponse(200, {
        success: false,
        error: 'No readings available. Please scan the GlucoNavii device first.',
        readings: [],
        deviceInfo: null,
      });
    }

    return this._makeResponse(200, {
      success: true,
      readings: readings.map((r) => ({
        value: r.value,
        unit: 'mg/dL',
        event: r.event || 0,
        timestamp: r.timestamp || null,
        classification: r.classification || null,
        raw: r.raw || null,
        isRawBlock: r.isRawBlock || false,
        isHeuristic: r.isHeuristic || false,
      })),
      deviceInfo: deviceInfo
        ? {
            serialNumber: deviceInfo.serialNumber,
            idm: deviceInfo.idm,
            model: deviceInfo.model || 'GlucoNavii NFC',
            manufacturer: deviceInfo.manufacturer || 'SD Biosensor',
            totalBlocks: deviceInfo.totalBlocks,
            readTimestamp: deviceInfo.readTimestamp,
          }
        : null,
      totalReadings: readings.length,
    });
  }

  /**
   * Calculate byte length of a string (works without Node.js Buffer).
   * Handles multi-byte UTF-8 characters correctly.
   * @param {string} str
   * @returns {number}
   */
  _byteLength(str) {
    // Use Buffer if available (Node.js / some RN polyfills)
    if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') {
      return Buffer.byteLength(str, 'utf8');
    }
    // Manual UTF-8 byte length calculation for React Native
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (code <= 0x7f) bytes += 1;
      else if (code <= 0x7ff) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff) {
        // Surrogate pair — 4 bytes, skip next char
        bytes += 4;
        i++;
      } else bytes += 3;
    }
    return bytes;
  }

  /**
   * Build a CORS preflight response for OPTIONS requests.
   * @returns {string} Complete HTTP response
   */
  _makeCorsPreflightResponse() {
    return (
      'HTTP/1.1 204 No Content\r\n' +
      'Access-Control-Allow-Origin: *\r\n' +
      'Access-Control-Allow-Methods: GET, OPTIONS\r\n' +
      'Access-Control-Allow-Headers: Content-Type\r\n' +
      'Access-Control-Max-Age: 86400\r\n' +
      'Content-Length: 0\r\n' +
      'Connection: close\r\n' +
      '\r\n'
    );
  }

  _makeResponse(statusCode, body) {
    const statusTexts = {
      200: 'OK',
      404: 'Not Found',
      500: 'Internal Server Error',
    };

    const jsonBody = JSON.stringify(body);
    const statusText = statusTexts[statusCode] || 'Unknown';

    return (
      `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
      'Content-Type: application/json\r\n' +
      `Content-Length: ${this._byteLength(jsonBody)}\r\n` +
      'Access-Control-Allow-Origin: *\r\n' +
      'Access-Control-Allow-Methods: GET, OPTIONS\r\n' +
      'Access-Control-Allow-Headers: Content-Type\r\n' +
      'Connection: close\r\n' +
      '\r\n' +
      jsonBody
    );
  }
}

export default HttpBridge;
