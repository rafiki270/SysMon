import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sysmon/board.dart';
import 'package:sysmon/dashboard_api.dart';

void main() {
  test('mobile connection code requires HTTPS and preserves the TLS pin', () {
    final pin = List.filled(64, 'a').join();
    String code(String url) => base64Url.encode(
      utf8.encode(
        jsonEncode({
          'url': url,
          'token': List.filled(43, 'x').join(),
          'pin': pin,
        }),
      ),
    );
    final config = DashboardConnection.fromCode(
      code('https://dictator.local:7740'),
    );
    expect(config.base.host, 'dictator.local');
    expect(config.pin, pin);
    expect(
      () => DashboardConnection.fromCode(code('http://dictator.local:7740')),
      throwsFormatException,
    );
  });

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
