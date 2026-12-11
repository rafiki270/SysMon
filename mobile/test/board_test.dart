import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nsd/nsd.dart' as nsd;
import 'package:sysmon/board.dart';
import 'package:sysmon/dashboard_api.dart';
import 'package:sysmon/dashboard_discovery.dart';

void main() {
  test(
    'DNS-SD uses the advertised IPv4 address and keeps the saved server',
    () {
      final pin = List.filled(64, 'a').join();
      final id = List.filled(43, 'x').join();
      nsd.Service advertisement(String ip, String name, String serverId) =>
          nsd.Service(
            name: name,
            host: 'dictator.local',
            port: 7740,
            txt: {
              'v': Uint8List.fromList(utf8.encode('1')),
              'ip': Uint8List.fromList(utf8.encode(ip)),
              'id': Uint8List.fromList(utf8.encode(serverId)),
              'pin': Uint8List.fromList(utf8.encode(pin)),
            },
          );
      final a = discoveredServer(
        advertisement('192.168.1.229', 'Dictator', id),
      )!;
      final b = discoveredServer(
        advertisement(
          '192.168.1.182',
          'Liberator',
          List.filled(43, 'y').join(),
        ),
      )!;
      final moved = discoveredServer(
        advertisement('192.168.1.230', 'Dictator', id),
      )!;
      expect(a.base.toString(), 'https://192.168.1.229:7740');
      expect(DashboardConnection.saved(a.serialize())!.key, a.key);
      expect(
        discoveredServer(advertisement('dictator.local', 'Dictator', id)),
        isNull,
      );
      expect(discoverSelection(null, [a]), a);
      expect(discoverSelection(null, [a, b]), isNull);
      expect(discoverSelection(a, []), a);
      expect(discoverSelection(a, [b, moved]), moved);
    },
  );

  testWidgets(
    'portrait stacks the same panels shown side by side in landscape',
    (tester) async {
      Widget subject(bool wide) => MaterialApp(
        home: Scaffold(
          body: BoardGrid(
            view: BoardView.radial,
            wide: wide,
            items: const [Text('Machine one'), Text('Machine two')],
            footer: null,
          ),
        ),
      );
      await tester.pumpWidget(subject(true));
      expect(
        tester.getTopLeft(find.text('Machine one')).dy,
        tester.getTopLeft(find.text('Machine two')).dy,
      );
      await tester.pumpWidget(subject(false));
      expect(
        tester.getTopLeft(find.text('Machine one')).dx,
        tester.getTopLeft(find.text('Machine two')).dx,
      );
      expect(
        tester.getTopLeft(find.text('Machine two')).dy,
        greaterThan(tester.getTopLeft(find.text('Machine one')).dy),
      );
    },
  );
}
