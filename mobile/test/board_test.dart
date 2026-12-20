import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nsd/nsd.dart' as nsd;
import 'package:sysmon/account_board.dart';
import 'package:sysmon/board.dart';
import 'package:sysmon/dashboard_api.dart';
import 'package:sysmon/dashboard_discovery.dart';
import 'package:sysmon/main.dart';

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

  testWidgets(
    'machine readings fit a phone and round incoming GB measurements',
    (tester) async {
      await tester.pumpWidget(
        const MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: 440,
              child: BoardGrid(
                view: BoardView.radial,
                wide: false,
                items: [
                  MachineTile({
                    'name': 'Maxis',
                    'status': 'live',
                    'address': '192.168.1.90',
                    'cpu': 100,
                    'gpu': 0,
                    'mem': 59,
                    'memUsed': 79.080329216,
                    'memTotal': 134.55532,
                    'disk': 97,
                    'diskFree': 56.506130432,
                    'vram': 90,
                    'vramUsed': 21.646484375,
                    'vramTotal': 24,
                  }, BoardView.radial),
                ],
              ),
            ),
          ),
        ),
      );
      expect(tester.getSize(find.byType(Gauge).first).width, lessThan(60));
      expect(find.text('VRAM'), findsOneWidget);
      expect(find.text('90%'), findsOneWidget);
      final vram = tester.getRect(find.text('21.6 / 24 GB'));
      final memory = tester.getRect(find.text('79.1 / 134.6 GB'));
      final disk = tester.getRect(find.text('56.5 GB free'));
      expect(memory.bottom, lessThan(vram.top));
      expect(vram.bottom, lessThan(disk.top));
      expect(disk.right, lessThan(tester.getRect(find.text('97%')).left));
    },
  );

  testWidgets('AI places real windows on their provider and machine', (
    tester,
  ) async {
    final accounts = <Json>[
      {'id': 'other', 'vendor': 'Muse', 'host': 'minis'},
      {
        'id': 'glm',
        'vendor': 'GLM',
        'label': 'Claude Code (GLM)',
        'host': 'maxis',
      },
      {'id': 'grok', 'vendor': 'Grok', 'host': 'minis'},
      {
        'id': 'gemini',
        'vendor': 'Antigravity',
        'host': 'dictator',
        'windows': [
          {'label': 'Gemini · weekly', 'used': 70},
          {'label': 'Claude & GPT · weekly', 'used': 99},
        ],
      },
      {
        'id': 'claude',
        'vendor': 'Claude',
        'host': 'dictator',
        'windows': [
          {'label': 'Weekly · Opus', 'used': 53},
          {'label': 'Weekly · Fable', 'used': 76},
          {'label': 'Weekly', 'used': 100},
          {'label': 'five hour', 'used': 5},
        ],
      },
      {
        'id': 'codex',
        'vendor': 'Codex',
        'host': 'minis',
        'windows': [
          {'label': 'Weekly', 'used': 2},
        ],
      },
      {
        'id': 'codex2',
        'vendor': 'Codex',
        'host': 'maxis',
        'windows': [
          {'label': 'Weekly', 'used': 22},
        ],
      },
      {
        'id': 'kimi',
        'vendor': 'Kimi',
        'host': 'dictator',
        'hosts': ['dictator', 'maxis'],
        'windows': [
          {'label': 'month_code', 'used': 30},
          {'label': '5h', 'used': 0},
          {'label': 'month_total', 'used': 12},
        ],
      },
    ];
    expect(orderedAccounts(accounts).map((a) => a['id']), [
      'codex',
      'codex2',
      'claude',
      'gemini',
      'kimi',
      'glm',
      'grok',
      'other',
    ]);
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(440, 1400);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: AccountBoard(
            now: DateTime(2026),
            accounts: accounts,
            machines: const [
              {'id': 'minis', 'name': 'Minis'},
              {'id': 'maxis', 'name': 'Maxis'},
              {'id': 'dictator', 'name': 'dictator', 'os': 'MAC'},
            ],
          ),
        ),
      ),
    );
    Finder tile(String id) => find.byWidgetPredicate(
      (widget) => widget is AccountTile && widget.data['id'] == id,
    );
    Finder inside(String id, Finder match) =>
        find.descendant(of: tile(id), matching: match);
    expect(inside('codex', find.byType(Gauge)), findsOneWidget);
    expect(inside('codex', find.text('Minis')), findsOneWidget);
    expect(inside('codex2', find.text('Maxis')), findsOneWidget);
    expect(inside('claude', find.text('Mac · dictator')), findsOneWidget);
    expect(inside('claude', find.byType(Gauge)), findsNWidgets(3));
    expect(inside('claude', find.text('Fable')), findsOneWidget);
    expect(inside('claude', find.text('24%')), findsOneWidget);
    expect(inside('gemini', find.byType(Gauge)), findsOneWidget);
    expect(inside('kimi', find.byType(Gauge)), findsNWidgets(2));
    expect(inside('kimi', find.text('Monthly')), findsOneWidget);
    expect(inside('kimi', find.text('Mac · dictator · Maxis')), findsOneWidget);
    expect(inside('kimi', find.text('5h')), findsOneWidget);
    expect(inside('kimi', find.text('Monthly coding')), findsOneWidget);
    expect(inside('kimi', find.text('70% left')), findsOneWidget);
    expect(find.byType(LinearProgressIndicator), findsNothing);
    expect(find.textContaining('Opus'), findsNothing);
    expect(find.textContaining('Claude & GPT'), findsNothing);
    expect(find.text('GLM'), findsOneWidget);
    expect(find.text('GEMINI'), findsOneWidget);
    expect(
      tester.getSize(tile('claude')).width,
      greaterThan(2 * tester.getSize(tile('codex')).width),
    );
    tester.view.physicalSize = const Size(1100, 720);
    await tester.pumpAndSettle();
    expect(
      tester.getTopLeft(tile('claude')).dy,
      tester.getTopLeft(tile('codex')).dy,
    );
    expect(
      tester.getSize(tile('kimi')).width,
      tester.getSize(tile('codex')).width,
    );
  });

  testWidgets('1c expands history across phones and highlights core count', (
    tester,
  ) async {
    final chart = find.byWidgetPredicate(
      (w) => w is CustomPaint && w.painter is Spark,
    );
    for (final width in [320.0, 390.0, 440.0, 670.0]) {
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: width,
              child: BoardGrid(
                view: BoardView.numerals,
                wide: false,
                items: const [
                  MachineTile({
                    'id': 'one',
                    'os': 'LINUX',
                    'cores': 32,
                    'distro': 'ubuntu',
                  }, BoardView.numerals),
                  MachineTile({
                    'id': 'two',
                    'os': 'LINUX',
                    'distro': 'debian',
                  }, BoardView.numerals),
                ],
              ),
            ),
          ),
        ),
      );
      final rect = tester.getRect(chart.first);
      expect(rect.height, greaterThanOrEqualTo(60));
      final memory = tester.getRect(find.text('MEM').first);
      if (width < 520) {
        expect(rect.width, width - 36);
        expect(rect.bottom, lessThan(memory.top));
      } else {
        expect(rect.width, greaterThan(300));
        expect(rect.right, lessThan(memory.left));
      }
      final icons = tester.widgetList<Image>(find.byType(Image));
      expect(icons.map((i) => i.semanticLabel), ['Ubuntu', 'Linux']);
      final count = tester.widget<Text>(find.text('32 cores'));
      final number = (count.textSpan! as TextSpan).children!.first as TextSpan;
      expect(number.style!.fontWeight, FontWeight.w700);
      expect(number.style!.fontSize, greaterThan(count.style!.fontSize!));
    }
  });

  testWidgets(
    'reset order follows visible future quotas and keeps ties stable',
    (tester) async {
      final start = DateTime.utc(2026);
      Json quota(String label, int minutes) => {
        'label': label,
        'used': 0,
        'resetAt': start.add(Duration(minutes: minutes)).millisecondsSinceEpoch,
      };
      final accounts = <Json>[
        {
          'id': 'auth',
          'vendor': 'Claude',
          'status': 'auth',
          'windows': [quota('Weekly', 1)],
        },
        {
          'id': 'kimi',
          'vendor': 'Kimi',
          'windows': [
            quota('Monthly', 90),
            quota('5h', 3),
            quota('month_code', 40),
          ],
        },
        {
          'id': 'gemini',
          'vendor': 'Gemini',
          'windows': [quota('Google', 12), quota('Claude & GPT', 1)],
        },
        {
          'id': 'claude',
          'vendor': 'Claude',
          'windows': [
            quota('Weekly', 60),
            quota('Fable', 20),
            quota('5h', 70),
            quota('Opus', 1),
          ],
        },
        {
          'id': 'codex',
          'vendor': 'Codex',
          'windows': [quota('Weekly', 12), quota('5h', -5)],
        },
        {
          'id': 'other',
          'vendor': 'Other',
          'windows': [quota('Daily', 0)],
        },
      ];
      Future<void> render(int minutes, AccountSort sort) => tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: AccountBoard(
              accounts: accounts,
              machines: const [],
              sort: sort,
              now: start.add(Duration(minutes: minutes)),
            ),
          ),
        ),
      );
      Iterable<Object?> order() => tester
          .widgetList<AccountTile>(find.byType(AccountTile))
          .map((tile) => tile.data['id']);
      Finder card(String id) =>
          find.byWidgetPredicate((w) => w is AccountTile && w.data['id'] == id);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetPhysicalSize);
      for (final width in [440.0, 820.0, 1280.0]) {
        tester.view.physicalSize = Size(width, 1300);
        await render(0, AccountSort.provider);
        expect(order(), ['codex', 'claude', 'gemini', 'kimi', 'other', 'auth']);
        expect(
          tester.getTopLeft(card('auth')).dy,
          greaterThan(tester.getBottomLeft(card('other')).dy),
        );
        await render(0, AccountSort.reset);
        expect(order(), ['kimi', 'codex', 'gemini', 'claude', 'other', 'auth']);
        final small = tester.getSize(card('codex')).width;
        expect(tester.getSize(card('auth')).width, closeTo(small, .01));
        expect(tester.getSize(card('kimi')).width, closeTo(small, .01));
        expect(tester.getSize(card('claude')).width, greaterThan(small * 2));
        await render(3, AccountSort.reset);
        expect(order(), ['codex', 'gemini', 'claude', 'kimi', 'other', 'auth']);
        expect(
          tester.getTopLeft(card('auth')).dy,
          greaterThan(tester.getBottomLeft(card('kimi')).dy),
        );
        await render(41, AccountSort.reset);
        // Once all other deadlines pass, provider order breaks their tie.
        expect(order(), ['claude', 'kimi', 'codex', 'gemini', 'other', 'auth']);
      }
    },
  );

  testWidgets('Settings and tapping the selected AI tab share a saved sort', (
    tester,
  ) async {
    FlutterSecureStorage.setMockInitialValues({});
    await tester.pumpWidget(const SysMon());
    await tester.pumpAndSettle();
    expect(find.text('Provider order'), findsOneWidget);
    await tester.tap(find.text('Provider order'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Reset soonest').last);
    await tester.pumpAndSettle();
    await tester.tap(find.text('AI'));
    await tester.pumpAndSettle();
    expect(find.text('OPS · RESET SOONEST'), findsOneWidget);
    await tester.tap(find.text('AI'));
    await tester.pumpAndSettle();
    expect(find.text('OPS · AI ACCOUNTS'), findsOneWidget);
    await tester.tap(find.text('AI'));
    await tester.pumpAndSettle();
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pumpWidget(const SysMon());
    await tester.pumpAndSettle();
    expect(find.text('Reset soonest'), findsOneWidget);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  test('unavailable and >=15m stale machines sort below and reorder cleanly', () {
    final now = DateTime.utc(2026, 12, 20, 12, 0);
    final machines = <Json>[
      {'id': 'offline', 'status': 'offline', 'sampledAt': null},
      {
        'id': 'live',
        'status': 'live',
        'sampledAt': now.millisecondsSinceEpoch,
      },
      {
        'id': 'stale14',
        'status': 'stale',
        'lastSuccessAt': now
            .subtract(const Duration(minutes: 14))
            .millisecondsSinceEpoch,
      },
      {
        'id': 'stale15',
        'status': 'stale',
        'lastSuccessAt': now
            .subtract(const Duration(minutes: 15))
            .millisecondsSinceEpoch,
      },
      {
        'id': 'live2',
        'status': 'live',
        'sampledAt': now.millisecondsSinceEpoch,
      },
    ];
    expect(isMachineUnavailable(machines[0], now), isTrue);
    expect(isMachineUnavailable(machines[1], now), isFalse);
    expect(isMachineUnavailable(machines[2], now), isFalse);
    expect(isMachineUnavailable(machines[3], now), isTrue);
    expect(
      orderedMachines(machines, const [], now).map((m) => m['id']),
      ['live', 'stale14', 'live2', 'offline', 'stale15'],
    );

    // Reorder within active group
    final movedActive = reorderMachineOrder(machines, const [], 'live2', 0, now);
    expect(
      orderedMachines(machines, movedActive, now).map((m) => m['id']),
      ['live2', 'live', 'stale14', 'offline', 'stale15'],
    );

    // Attempting to drag an unavailable machine above active machines keeps it
    // below active machines (clamped to the top of the unavailable group).
    final movedUnavailable = reorderMachineOrder(
      machines,
      movedActive,
      'stale15',
      0,
      now,
    );
    expect(
      orderedMachines(machines, movedUnavailable, now).map((m) => m['id']),
      ['live2', 'live', 'stale14', 'stale15', 'offline'],
    );
  });

  testWidgets('MachineTile greys out offline and >=15m stale machines', (
    tester,
  ) async {
    final now = DateTime.utc(2026, 12, 20, 12, 0);
    final liveTile = MachineTile(
      {
        'id': 'dictator',
        'name': 'dictator',
        'status': 'live',
        'sampledAt': now.millisecondsSinceEpoch,
      },
      BoardView.radial,
      now: now,
    );
    final briefStaleTile = MachineTile(
      {
        'id': 'minis',
        'name': 'Minis',
        'status': 'stale',
        'lastSuccessAt': now
            .subtract(const Duration(minutes: 5))
            .millisecondsSinceEpoch,
      },
      BoardView.radial,
      now: now,
    );
    final oldStaleTile = MachineTile(
      {
        'id': 'maxis',
        'name': 'Maxis',
        'status': 'stale',
        'lastSuccessAt': now
            .subtract(const Duration(minutes: 16))
            .millisecondsSinceEpoch,
      },
      BoardView.radial,
      now: now,
    );
    final offlineTile = MachineTile(
      {'id': 'rog', 'name': 'ROG Ally', 'status': 'offline', 'sampledAt': null},
      BoardView.radial,
      now: now,
    );

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: ListView(
            children: [liveTile, briefStaleTile, oldStaleTile, offlineTile],
          ),
        ),
      ),
    );
    Finder filterIn(String id) => find.descendant(
      of: find.byWidgetPredicate(
        (w) => w is MachineTile && w.data['id'] == id,
      ),
      matching: find.byType(ColorFiltered),
    );
    expect(filterIn('dictator'), findsNothing);
    expect(filterIn('minis'), findsNothing);
    expect(filterIn('maxis'), findsOneWidget);
    expect(filterIn('rog'), findsOneWidget);
  });

  testWidgets(
    'portrait BoardGrid supports long-press drag reordering up and down',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(440, 1200);
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetPhysicalSize);

      final now = DateTime.utc(2026, 12, 20, 12, 0);
      final machines = <Json>[
        {'id': 'a', 'name': 'Alpha', 'status': 'live', 'sampledAt': now.millisecondsSinceEpoch},
        {'id': 'b', 'name': 'Beta', 'status': 'live', 'sampledAt': now.millisecondsSinceEpoch},
        {'id': 'c', 'name': 'Gamma', 'status': 'live', 'sampledAt': now.millisecondsSinceEpoch},
      ];
      var order = <String>['a', 'b', 'c'];

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: StatefulBuilder(
              builder: (context, setState) {
                final displayed = orderedMachines(machines, order, now);
                return BoardGrid(
                  view: BoardView.radial,
                  wide: false,
                  onReorder: (oldIndex, newIndex) {
                    setState(() {
                      order = reorderMachineOrder(
                        machines,
                        order,
                        displayed[oldIndex]['id'] as String,
                        newIndex,
                        now,
                      );
                    });
                  },
                  items: [
                    for (final m in displayed)
                      MachineTile(
                        m,
                        BoardView.radial,
                        now: now,
                        key: ValueKey('${m['id']}'),
                      ),
                  ],
                );
              },
            ),
          ),
        ),
      );

      Finder tile(String id) => find.byWidgetPredicate(
        (w) => w is MachineTile && w.data['id'] == id,
      );
      Future<void> longPressDrag(Offset from, Offset to) async {
        final gesture = await tester.startGesture(from);
        await tester.pump(const Duration(milliseconds: 600));
        const steps = 12;
        final delta = (to - from) / steps.toDouble();
        for (var i = 0; i < steps; i++) {
          await gesture.moveBy(delta);
          await tester.pump(const Duration(milliseconds: 40));
        }
        await tester.pumpAndSettle();
        await gesture.up();
        await tester.pumpAndSettle();
      }

      final startDown = tester.getCenter(tile('a'));
      final endDown = Offset(
        startDown.dx,
        tester.getBottomLeft(tile('c')).dy + 40,
      );
      await longPressDrag(startDown, endDown);

      expect(order, ['b', 'c', 'a']);
      expect(
        tester.getTopLeft(find.text('BETA')).dy,
        lessThan(tester.getTopLeft(find.text('ALPHA')).dy),
      );

      // Drag the bottom item back up to the top.
      final startUp = tester.getCenter(tile('a'));
      final endUp = Offset(startUp.dx, tester.getTopLeft(tile('b')).dy);
      await longPressDrag(startUp, endUp);

      expect(order, ['a', 'b', 'c']);
      expect(
        tester.getTopLeft(find.text('ALPHA')).dy,
        lessThan(tester.getTopLeft(find.text('BETA')).dy),
      );
    },
  );

  testWidgets(
    'landscape BoardGrid supports long-press drag reordering across grid cells',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(1000, 600);
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetPhysicalSize);

      final now = DateTime.utc(2026, 12, 20, 12, 0);
      final machines = <Json>[
        {'id': 'a', 'name': 'Alpha', 'status': 'live', 'sampledAt': now.millisecondsSinceEpoch},
        {'id': 'b', 'name': 'Beta', 'status': 'live', 'sampledAt': now.millisecondsSinceEpoch},
      ];
      var order = <String>['a', 'b'];

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: StatefulBuilder(
              builder: (context, setState) {
                final displayed = orderedMachines(machines, order, now);
                return BoardGrid(
                  view: BoardView.radial,
                  wide: true,
                  onReorder: (oldIndex, newIndex) {
                    setState(() {
                      order = reorderMachineOrder(
                        machines,
                        order,
                        displayed[oldIndex]['id'] as String,
                        newIndex,
                        now,
                      );
                    });
                  },
                  items: [
                    for (final m in displayed)
                      MachineTile(
                        m,
                        BoardView.radial,
                        now: now,
                        key: ValueKey(m['id']),
                      ),
                  ],
                );
              },
            ),
          ),
        ),
      );

      final firstCenter = tester.getCenter(find.text('ALPHA'));
      final secondCenter = tester.getCenter(find.text('BETA'));
      final gesture = await tester.startGesture(firstCenter);
      await tester.pump(const Duration(milliseconds: 600));
      await gesture.moveTo(secondCenter);
      await tester.pumpAndSettle();
      await gesture.up();
      await tester.pumpAndSettle();

      expect(order, ['b', 'a']);
      expect(
        tester.getTopLeft(find.text('BETA')).dx,
        lessThan(tester.getTopLeft(find.text('ALPHA')).dx),
      );
    },
  );
}
