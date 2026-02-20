/**
 * Glucometer NFC Bridge App
 *
 * Reads glucose data from SD Biosensor GlucoNavii NFC (FeliCa/NFC-F)
 * and serves it via a local HTTP server for any consuming application.
 *
 * Device: SD Biosensor GlucoNavii NFC
 *   - Protocol: FeliCa Lite-S (NFC-F / ISO 18092)
 *   - NDEF MIME: application/sdbi
 *   - Memory: up to 500 glucose readings
 *   - Range: 10–600 mg/dL
 *
 * Architecture:
 *   1. NfcReader.js     → reads raw FeliCa blocks via NfcTech.NfcF + transceive
 *   2. GlucoNaviiParser → decodes binary block data into glucose readings
 *   3. HttpBridge.js    → serves readings on http://127.0.0.1:48200
 *   4. App.js           → UI for scanning, viewing, and serving data
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  SafeAreaView,
  StatusBar,
  StyleSheet,
  Text,
  View,
  TouchableOpacity,
  FlatList,
  Alert,
  ScrollView,
  Platform,
  BackHandler,
} from 'react-native';
import NfcManager from 'react-native-nfc-manager';
import NfcReader from './src/services/NfcReader';
import HttpBridge from './src/services/HttpBridge';
import {
  COLORS,
  APP_VERSION,
  BRIDGE_PORT,
  classifyGlucoseReading,
  getClassificationColor,
  formatTimestamp,
} from './src/utils/constants';

const App = () => {
  // NFC state
  const [nfcSupported, setNfcSupported] = useState(null);
  const [nfcEnabled, setNfcEnabled] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanStatus, setScanStatus] = useState('');

  // Data state
  const [readings, setReadings] = useState([]);
  const [deviceInfo, setDeviceInfo] = useState(null);
  const [rawBlocks, setRawBlocks] = useState(null);
  const [lastScanTime, setLastScanTime] = useState(null);

  // Refs to always hold the latest data (avoids stale closures in bridge callbacks)
  const readingsRef = useRef(readings);
  const deviceInfoRef = useRef(deviceInfo);

  // Bridge state
  const [bridgeRunning, setBridgeRunning] = useState(false);
  const [bridgeConnections, setBridgeConnections] = useState(0);

  // Debug
  const [showDebug, setShowDebug] = useState(false);
  const [logs, setLogs] = useState([]);

  const httpBridge = useRef(null);

  // Logger helper
  const addLog = useCallback((message) => {
    const timestamp = new Date().toLocaleTimeString();
    setLogs((prev) => [`[${timestamp}] ${message}`, ...prev].slice(0, 100));
  }, []);

  // ─── Initialization ───────────────────────────────────────────────
  useEffect(() => {
    initNfc();
    startBridge();

    return () => {
      NfcReader.cleanup();
      stopBridge();
    };
  }, []);

  const initNfc = async () => {
    try {
      const supported = await NfcManager.isSupported();
      setNfcSupported(supported);
      addLog(`NFC supported: ${supported}`);

      if (supported) {
        await NfcManager.start();
        const enabled = await NfcManager.isEnabled();
        setNfcEnabled(enabled);
        addLog(`NFC enabled: ${enabled}`);
      }
    } catch (err) {
      addLog(`NFC init error: ${err.message}`);
      setNfcSupported(false);
    }
  };

  // ─── HTTP Bridge ──────────────────────────────────────────────────
  const startBridge = () => {
    try {
      httpBridge.current = new HttpBridge(BRIDGE_PORT, {
        onStart: () => {
          setBridgeRunning(true);
          addLog(`HTTP bridge started on port ${BRIDGE_PORT}`);
        },
        onStop: () => {
          setBridgeRunning(false);
          addLog('HTTP bridge stopped');
        },
        onRequest: (method, path) => {
          addLog(`Bridge request: ${method} ${path}`);
          setBridgeConnections((prev) => prev + 1);
        },
        getReadings: () => readingsRef.current,
        getDeviceInfo: () => deviceInfoRef.current,
        getVersion: () => APP_VERSION,
      });
      httpBridge.current.start();
    } catch (err) {
      addLog(`Bridge start error: ${err.message}`);
    }
  };

  const stopBridge = () => {
    if (httpBridge.current) {
      httpBridge.current.stop();
      httpBridge.current = null;
    }
  };

  // Keep refs in sync with latest state
  useEffect(() => {
    readingsRef.current = readings;
    deviceInfoRef.current = deviceInfo;
  }, [readings, deviceInfo]);

  // ─── NFC Scanning ─────────────────────────────────────────────────
  const handleScan = async () => {
    if (scanning) return;

    // Recheck NFC enabled state
    try {
      const enabled = await NfcManager.isEnabled();
      setNfcEnabled(enabled);
      if (!enabled) {
        Alert.alert(
          'NFC Disabled',
          'Please enable NFC in your device settings.',
          [
            { text: 'Open Settings', onPress: () => NfcManager.goToNfcSetting() },
            { text: 'Cancel', style: 'cancel' },
          ]
        );
        return;
      }
    } catch (e) {
      // ignore
    }

    setScanning(true);
    setScanStatus('Hold the GlucoNavii NFC near the back of your phone...');
    addLog('Starting NFC-F scan...');

    try {
      const result = await NfcReader.readGlucoNavii({
        onStatus: (status) => {
          setScanStatus(status);
          addLog(`Scan: ${status}`);
        },
      });

      if (result.success) {
        addLog(`Scan successful via ${result.techUsed}: ${result.measurements?.length || 0} measurements`);
        addLog(`Device ID: ${result.deviceId || 'unknown'}`);
        addLog(`Measurement count reported: ${result.measureCount || 0}`);

        // Convert measurements to readings for display
        const glucoseReadings = (result.measurements || []).map((m, idx) => ({
          id: `reading-${idx}`,
          value: m.glucose,
          event: m.mealTag === 'post-meal' ? 3 : m.mealTag === 'pre-meal' ? 2 : m.mealTag === 'fasting' ? 1 : 0,
          mealTag: m.mealTag,
          timestamp: m.timestamp,
          raw: m.raw,
          classification: m.glucose < 70 ? 'Low' : m.glucose > 180 ? 'High' : 'Normal',
        }));

        setReadings(glucoseReadings);
        setDeviceInfo({
          serialNumber: result.deviceId || '',
          deviceId: result.deviceId,
          techUsed: result.techUsed,
          measureCount: result.measureCount,
          readTimestamp: new Date().toISOString(),
          model: 'GlucoNavii NFC',
          manufacturer: 'SD Biosensor',
          unit: 'mg/dL',
        });
        setRawBlocks(result.measurements?.map(m => m.raw) || []);
        setLastScanTime(new Date());

        setScanStatus(
          `Read ${glucoseReadings.length} glucose readings via ${result.techUsed}`
        );
      } else {
        setScanStatus(`Scan failed: ${result.error}`);
        addLog(`Scan failed: ${result.error}`);
      }
    } catch (err) {
      setScanStatus(`Error: ${err.message}`);
      addLog(`Scan error: ${err.message}`);
    } finally {
      setScanning(false);
    }
  };

  // ─── Rendering ────────────────────────────────────────────────────

  const renderStatusBanner = () => {
    let bgColor = COLORS.success;
    let statusText = '';
    let icon = '●';

    if (nfcSupported === null) {
      bgColor = COLORS.warning;
      statusText = 'Checking NFC...';
      icon = '○';
    } else if (!nfcSupported) {
      bgColor = COLORS.error;
      statusText = 'NFC not supported on this device';
      icon = '✕';
    } else if (!nfcEnabled) {
      bgColor = COLORS.warning;
      statusText = 'NFC is disabled — tap to enable';
      icon = '⚠';
    } else {
      statusText = 'NFC Ready';
      icon = '✓';
    }

    return (
      <TouchableOpacity
        style={[styles.statusBanner, { backgroundColor: bgColor }]}
        onPress={() => {
          if (nfcSupported && !nfcEnabled) {
            NfcManager.goToNfcSetting();
          }
        }}
      >
        <Text style={styles.statusIcon}>{icon}</Text>
        <Text style={styles.statusText}>{statusText}</Text>
        <View style={styles.bridgeIndicator}>
          <View
            style={[
              styles.bridgeDot,
              { backgroundColor: bridgeRunning ? '#4CAF50' : '#F44336' },
            ]}
          />
          <Text style={styles.bridgeLabel}>
            Bridge {bridgeRunning ? 'ON' : 'OFF'}
          </Text>
        </View>
      </TouchableOpacity>
    );
  };

  const renderScanButton = () => (
    <TouchableOpacity
      style={[
        styles.scanButton,
        scanning && styles.scanButtonScanning,
        (!nfcSupported || !nfcEnabled) && styles.scanButtonDisabled,
      ]}
      onPress={handleScan}
      disabled={scanning || !nfcSupported || !nfcEnabled}
      activeOpacity={0.7}
    >
      <Text style={styles.scanButtonIcon}>{scanning ? '📡' : '📱'}</Text>
      <Text style={styles.scanButtonText}>
        {scanning ? 'Scanning...' : 'Scan GlucoNavii NFC'}
      </Text>
      {scanStatus ? (
        <Text style={styles.scanStatusText}>{scanStatus}</Text>
      ) : null}
    </TouchableOpacity>
  );

  const renderDeviceInfo = () => {
    if (!deviceInfo) return null;

    return (
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Device Information</Text>
        <View style={styles.infoRow}>
          <Text style={styles.infoLabel}>Serial Number</Text>
          <Text style={styles.infoValue}>{deviceInfo.serialNumber || '—'}</Text>
        </View>
        <View style={styles.infoRow}>
          <Text style={styles.infoLabel}>Device ID</Text>
          <Text style={styles.infoValue}>{deviceInfo.deviceId || '—'}</Text>
        </View>
        {deviceInfo.techUsed && (
          <View style={styles.infoRow}>
            <Text style={styles.infoLabel}>NFC Tech</Text>
            <Text style={styles.infoValue}>{deviceInfo.techUsed}</Text>
          </View>
        )}
        {deviceInfo.measureCount != null && (
          <View style={styles.infoRow}>
            <Text style={styles.infoLabel}>Measure Count</Text>
            <Text style={styles.infoValue}>{deviceInfo.measureCount}</Text>
          </View>
        )}
        <View style={styles.infoRow}>
          <Text style={styles.infoLabel}>Readings Found</Text>
          <Text style={styles.infoValue}>{readings.length}</Text>
        </View>
        {lastScanTime && (
          <View style={styles.infoRow}>
            <Text style={styles.infoLabel}>Last Scan</Text>
            <Text style={styles.infoValue}>
              {formatTimestamp(lastScanTime)}
            </Text>
          </View>
        )}
      </View>
    );
  };

  const renderReadingItem = ({ item, index }) => {
    const classification = classifyGlucoseReading(item.value);
    const color = getClassificationColor(classification);

    return (
      <View style={[styles.readingItem, { borderLeftColor: color }]}>
        <View style={styles.readingMain}>
          <Text style={[styles.readingValue, { color }]}>
            {item.value} <Text style={styles.readingUnit}>mg/dL</Text>
          </Text>
          <Text style={styles.readingClassification}>{classification}</Text>
        </View>
        <View style={styles.readingMeta}>
          {item.timestamp && (
            <Text style={styles.readingDate}>
              {formatTimestamp(new Date(item.timestamp))}
            </Text>
          )}
          {item.event !== undefined && (
            <Text style={styles.readingEvent}>
              {['General', 'Fasting', 'Pre-meal', 'Post-meal', 'Bedtime'][
                item.event
              ] || `Event ${item.event}`}
            </Text>
          )}
        </View>
      </View>
    );
  };

  const renderReadings = () => {
    if (readings.length === 0) return null;

    return (
      <View style={styles.card}>
        <Text style={styles.cardTitle}>
          Glucose Readings ({readings.length})
        </Text>
        <FlatList
          data={readings}
          keyExtractor={(item, idx) => `reading-${idx}`}
          renderItem={renderReadingItem}
          scrollEnabled={false}
        />
      </View>
    );
  };

  const renderBridgeInfo = () => (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>Bridge Server</Text>
      <View style={styles.infoRow}>
        <Text style={styles.infoLabel}>Status</Text>
        <Text
          style={[
            styles.infoValue,
            { color: bridgeRunning ? COLORS.success : COLORS.error },
          ]}
        >
          {bridgeRunning ? 'Running' : 'Stopped'}
        </Text>
      </View>
      <View style={styles.infoRow}>
        <Text style={styles.infoLabel}>Port</Text>
        <Text style={styles.infoValue}>{BRIDGE_PORT}</Text>
      </View>
      <View style={styles.infoRow}>
        <Text style={styles.infoLabel}>URL</Text>
        <Text style={styles.infoValue}>http://127.0.0.1:{BRIDGE_PORT}</Text>
      </View>
      <View style={styles.infoRow}>
        <Text style={styles.infoLabel}>Requests Served</Text>
        <Text style={styles.infoValue}>{bridgeConnections}</Text>
      </View>
      <Text style={styles.bridgeHint}>
        Open the consuming web app in Chrome on this device.{'\n'}
        The web app will read data from this bridge automatically.
      </Text>
    </View>
  );

  const renderDebug = () => {
    if (!showDebug) return null;

    return (
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Debug Log</Text>
        {rawBlocks && (
          <View style={styles.rawBlocksContainer}>
            <Text style={styles.debugSubtitle}>
              Raw Blocks ({rawBlocks.length})
            </Text>
            {rawBlocks.map((block, idx) => (
              <Text key={idx} style={styles.rawBlockText}>
                Block {idx}: {block}
              </Text>
            ))}
          </View>
        )}
        <ScrollView style={styles.logsContainer} nestedScrollEnabled={true}>
          <Text style={styles.debugSubtitle}>Event Log</Text>
          {logs.map((log, idx) => (
            <Text key={idx} style={styles.logText}>
              {log}
            </Text>
          ))}
        </ScrollView>
      </View>
    );
  };

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor={COLORS.primary} />

      {/* Header */}
      <View style={styles.header}>
        <Text style={styles.headerTitle}>GlucoNFC</Text>
        <Text style={styles.headerSubtitle}>GlucoNavii NFC Reader</Text>
        <TouchableOpacity
          style={styles.debugToggle}
          onPress={() => setShowDebug(!showDebug)}
        >
          <Text style={styles.debugToggleText}>{showDebug ? '🔧' : '⚙️'}</Text>
        </TouchableOpacity>
      </View>

      <ScrollView
        style={styles.content}
        contentContainerStyle={styles.contentContainer}
      >
        {renderStatusBanner()}
        {renderScanButton()}
        {renderDeviceInfo()}
        {renderReadings()}
        {renderBridgeInfo()}
        {renderDebug()}

        <Text style={styles.footer}>
          Glucometer NFC Bridge v{APP_VERSION}{'\n'}
          SD Biosensor GlucoNavii NFC Only
        </Text>
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#F5F5F5',
  },
  header: {
    backgroundColor: COLORS.primary,
    paddingHorizontal: 20,
    paddingVertical: 16,
    flexDirection: 'row',
    alignItems: 'center',
  },
  headerTitle: {
    fontSize: 22,
    fontWeight: 'bold',
    color: '#FFFFFF',
  },
  headerSubtitle: {
    fontSize: 13,
    color: '#BBDEFB',
    marginLeft: 12,
    marginTop: 4,
  },
  debugToggle: {
    marginLeft: 'auto',
    padding: 8,
  },
  debugToggleText: {
    fontSize: 20,
  },
  content: {
    flex: 1,
  },
  contentContainer: {
    padding: 16,
    paddingBottom: 32,
  },

  // Status banner
  statusBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 12,
    borderRadius: 8,
    marginBottom: 16,
  },
  statusIcon: {
    fontSize: 18,
    color: '#FFFFFF',
    fontWeight: 'bold',
    marginRight: 8,
  },
  statusText: {
    fontSize: 14,
    color: '#FFFFFF',
    fontWeight: '500',
    flex: 1,
  },
  bridgeIndicator: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  bridgeDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginRight: 4,
  },
  bridgeLabel: {
    fontSize: 11,
    color: '#FFFFFF',
    opacity: 0.9,
  },

  // Scan button
  scanButton: {
    backgroundColor: COLORS.primary,
    borderRadius: 16,
    padding: 24,
    alignItems: 'center',
    marginBottom: 16,
    elevation: 4,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.2,
    shadowRadius: 4,
  },
  scanButtonScanning: {
    backgroundColor: '#FF9800',
  },
  scanButtonDisabled: {
    backgroundColor: '#BDBDBD',
  },
  scanButtonIcon: {
    fontSize: 48,
    marginBottom: 8,
  },
  scanButtonText: {
    fontSize: 18,
    fontWeight: 'bold',
    color: '#FFFFFF',
  },
  scanStatusText: {
    fontSize: 12,
    color: '#E3F2FD',
    marginTop: 8,
    textAlign: 'center',
  },

  // Card
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    padding: 16,
    marginBottom: 16,
    elevation: 2,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.1,
    shadowRadius: 2,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: 'bold',
    color: '#333',
    marginBottom: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#E0E0E0',
    paddingBottom: 8,
  },

  // Info rows
  infoRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 6,
    borderBottomWidth: 0.5,
    borderBottomColor: '#F0F0F0',
  },
  infoLabel: {
    fontSize: 13,
    color: '#757575',
    flexShrink: 0,
    marginRight: 12,
  },
  infoValue: {
    fontSize: 13,
    color: '#333',
    fontWeight: '500',
    fontFamily: Platform.OS === 'android' ? 'monospace' : 'Menlo',
    flex: 1,
    textAlign: 'right',
    flexWrap: 'wrap',
  },

  // Reading item
  readingItem: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderLeftWidth: 4,
    backgroundColor: '#FAFAFA',
    borderRadius: 6,
    marginBottom: 6,
  },
  readingMain: {
    flex: 1,
  },
  readingValue: {
    fontSize: 20,
    fontWeight: 'bold',
  },
  readingUnit: {
    fontSize: 12,
    color: '#999',
    fontWeight: 'normal',
  },
  readingClassification: {
    fontSize: 11,
    color: '#999',
    marginTop: 2,
  },
  readingMeta: {
    alignItems: 'flex-end',
  },
  readingDate: {
    fontSize: 11,
    color: '#757575',
  },
  readingEvent: {
    fontSize: 10,
    color: '#9E9E9E',
    marginTop: 2,
  },

  // Bridge
  bridgeHint: {
    fontSize: 12,
    color: '#757575',
    marginTop: 12,
    fontStyle: 'italic',
    lineHeight: 18,
  },

  // Debug
  rawBlocksContainer: {
    marginBottom: 12,
    overflow: 'hidden',
  },
  debugSubtitle: {
    fontSize: 13,
    fontWeight: '600',
    color: '#555',
    marginBottom: 4,
  },
  rawBlockText: {
    fontSize: 10,
    fontFamily: Platform.OS === 'android' ? 'monospace' : 'Menlo',
    color: '#666',
    lineHeight: 16,
    flexWrap: 'wrap',
  },
  logsContainer: {
    maxHeight: 300,
    overflow: 'hidden',
  },
  logText: {
    fontSize: 10,
    fontFamily: Platform.OS === 'android' ? 'monospace' : 'Menlo',
    color: '#888',
    lineHeight: 16,
    flexWrap: 'wrap',
  },

  // Footer
  footer: {
    textAlign: 'center',
    fontSize: 11,
    color: '#BDBDBD',
    marginTop: 8,
    lineHeight: 18,
  },
});

export default App;
