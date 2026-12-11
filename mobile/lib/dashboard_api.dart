import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

typedef Json = Map<String, dynamic>;

class DashboardConnection {
  DashboardConnection._(this.base, this.token, this.pin);

  factory DashboardConnection.fromCode(String code) {
    try {
      final data =
          jsonDecode(
                utf8.decode(base64Url.decode(base64Url.normalize(code.trim()))),
              )
              as Json;
      final base = Uri.parse(data['url'] as String);
      final token = data['token'] as String;
      final pin = (data['pin'] as String? ?? '').toLowerCase();
      if (base.scheme != 'https' ||
          base.host.isEmpty ||
          base.userInfo.isNotEmpty ||
          (base.path.isNotEmpty && base.path != '/') ||
          base.hasQuery ||
          base.hasFragment ||
          !RegExp(r'^[A-Za-z0-9_-]{32,128}$').hasMatch(token) ||
          (pin.isNotEmpty && !RegExp(r'^[0-9a-f]{64}$').hasMatch(pin))) {
        throw const FormatException();
      }
      return DashboardConnection._(base, token, pin);
    } catch (_) {
      throw const FormatException(
        'Enter a valid SysMon server connection code.',
      );
    }
  }

  final Uri base;
  final String token;
  final String pin;
}

class DashboardApi {
  DashboardApi(this.connection)
    : _client = HttpClient(
        context: connection.pin.isEmpty
            ? null
            : SecurityContext(withTrustedRoots: false),
      ) {
    _client.connectionTimeout = const Duration(seconds: 5);
    _client.findProxy = (_) => 'DIRECT';
    if (connection.pin.isNotEmpty) {
      _client.badCertificateCallback = (certificate, host, port) =>
          host == connection.base.host &&
          port == connection.base.port &&
          sha256.convert(certificate.der).toString() == connection.pin &&
          DateTime.now().isBefore(certificate.endValidity) &&
          DateTime.now().isAfter(certificate.startValidity);
    }
  }

  final DashboardConnection connection;
  final HttpClient _client;
  static const storage = FlutterSecureStorage();
  static const connectionKey = 'sysmon.dashboard';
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
    request.headers.set(
      HttpHeaders.authorizationHeader,
      'Bearer ${connection.token}',
    );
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
