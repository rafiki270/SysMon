import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

typedef Json = Map<String, dynamic>;

class DashboardConnection {
  DashboardConnection._(this.id, this.name, this.ip, this.port, this.pin);

  static DashboardConnection? tryParse(dynamic data) {
    if (data is! Json) return null;
    final id = data['id'];
    final name = data['name'];
    final ip = data['ip'];
    final port = data['port'];
    final pin = data['pin'];
    if (id is! String ||
        !RegExp(r'^[A-Za-z0-9_-]{32,128}$').hasMatch(id) ||
        name is! String ||
        name.trim().isEmpty ||
        ip is! String ||
        InternetAddress.tryParse(ip)?.type != InternetAddressType.IPv4 ||
        port is! int ||
        port < 1 ||
        port > 65535 ||
        pin is! String ||
        !RegExp(r'^[a-f0-9]{64}$').hasMatch(pin)) {
      return null;
    }
    return DashboardConnection._(id, name.trim(), ip, port, pin);
  }

  static DashboardConnection? saved(String? value) {
    if (value == null) return null;
    try {
      return tryParse(jsonDecode(value));
    } catch (_) {
      return null;
    }
  }

  static DashboardConnection? legacy(String? value) {
    if (value == null) return null;
    try {
      final old =
          jsonDecode(utf8.decode(base64Url.decode(base64Url.normalize(value))))
              as Json;
      final url = Uri.parse(old['url'] as String);
      if (url.scheme != 'https') return null;
      return tryParse({
        'id': old['pin'],
        'name': 'Saved SysMon server',
        'ip': url.host,
        'port': url.port,
        'pin': old['pin'],
      });
    } catch (_) {
      return null;
    }
  }

  final String id;
  final String name;
  final String ip;
  final int port;
  final String pin;

  String get key => '$id:$pin';
  Uri get base => Uri(scheme: 'https', host: ip, port: port);
  String get label => '$name · $ip:$port';
  String serialize() =>
      jsonEncode({'id': id, 'name': name, 'ip': ip, 'port': port, 'pin': pin});
}

class DashboardApi {
  DashboardApi(this.connection)
    : _client = HttpClient(context: SecurityContext(withTrustedRoots: false)) {
    _client.connectionTimeout = const Duration(seconds: 5);
    _client.findProxy = (_) => 'DIRECT';
    _client.badCertificateCallback = (certificate, host, port) =>
        host == connection.base.host &&
        port == connection.base.port &&
        sha256.convert(certificate.der).toString() == connection.pin &&
        DateTime.now().isBefore(certificate.endValidity) &&
        DateTime.now().isAfter(certificate.startValidity);
  }

  final DashboardConnection connection;
  final HttpClient _client;
  static const storage = FlutterSecureStorage();
  static const selectionKey = 'sysmon.server';
  static const previousSelectionKey = 'sysmon.dashboard';
  static const maxBody = 8 * 1024 * 1024;

  Future<Json> read(String path, [Json? body]) async {
    try {
      return await _read(path, body).timeout(const Duration(seconds: 8));
    } on HandshakeException {
      throw const DashboardError('Could not verify the server certificate.');
    } on TimeoutException {
      throw const DashboardError('The SysMon server did not respond.');
    } on SocketException {
      throw const DashboardError('The SysMon server could not be reached.');
    } on FormatException {
      throw const DashboardError('Received an invalid SysMon response.');
    }
  }

  Future<Json> _read(String path, Json? body) async {
    final url = connection.base.replace(path: '/v1/$path');
    final request = await _client.openUrl(body == null ? 'GET' : 'POST', url);
    request.followRedirects = false;
    if (body != null) {
      request.headers.contentType = ContentType.json;
      request.write(jsonEncode(body));
    }
    final response = await request.close();
    final bytes = <int>[];
    await for (final chunk in response) {
      if (bytes.length + chunk.length > maxBody) {
        throw const DashboardError('The SysMon response is too large.');
      }
      bytes.addAll(chunk);
    }
    final data = jsonDecode(utf8.decode(bytes));
    if (data is! Json) throw const FormatException();
    if (response.statusCode != HttpStatus.ok) {
      throw DashboardError(
        data['error'] as String? ?? 'The SysMon server rejected this request.',
      );
    }
    return data;
  }

  void close() => _client.close(force: true);
}

class DashboardError implements Exception {
  const DashboardError(this.message);
  final String message;
  @override
  String toString() => message;
}

List<Json> objects(dynamic value) =>
    value is List ? value.whereType<Json>().toList() : <Json>[];
