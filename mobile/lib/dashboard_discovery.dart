import 'dart:convert';
import 'dart:io';

import 'package:nsd/nsd.dart' as nsd;

import 'dashboard_api.dart';

const dashboardServiceType = '_sysmon-board._tcp';

DashboardConnection? discoveredServer(nsd.Service service) {
  String? txt(String key) {
    final bytes = service.txt?[key];
    return bytes == null ? null : utf8.decode(bytes, allowMalformed: true);
  }

  if (txt('v') != '1') return null;
  final addresses = [
    txt('ip'),
    for (final address in service.addresses ?? <InternetAddress>[])
      address.address,
  ];
  for (final address in addresses) {
    final server = DashboardConnection.tryParse({
      'id': txt('id'),
      'name': service.name,
      'ip': address,
      'port': service.port,
      'pin': txt('pin'),
    });
    if (server != null) return server;
  }
  return null;
}

DashboardConnection? discoverSelection(
  DashboardConnection? saved,
  List<DashboardConnection> discovered,
) {
  if (saved == null) return discovered.length == 1 ? discovered.single : null;
  for (final server in discovered) {
    if (server.key == saved.key ||
        saved.id == saved.pin &&
            server.pin == saved.pin &&
            server.ip == saved.ip &&
            server.port == saved.port) {
      return server;
    }
  }
  return saved;
}
