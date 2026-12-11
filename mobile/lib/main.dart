import 'dart:async';

import 'package:flutter/material.dart';

import 'board.dart';
import 'dashboard_api.dart';
import 'settings_screen.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(const SysMon());
}

class SysMon extends StatelessWidget {
  const SysMon({super.key});

  @override
  Widget build(BuildContext context) => MaterialApp(
    title: 'SysMon',
    debugShowCheckedModeBanner: false,
    theme: ThemeData(
      brightness: Brightness.dark,
      colorScheme: const ColorScheme.dark(
        primary: green,
        surface: panel,
        error: red,
        onSurface: ink,
      ),
      scaffoldBackgroundColor: background,
      fontFamily: 'monospace',
      dividerColor: line,
      inputDecorationTheme: const InputDecorationTheme(
        border: OutlineInputBorder(),
        isDense: true,
      ),
    ),
    home: const DashboardPage(),
  );
}

class DashboardPage extends StatefulWidget {
  const DashboardPage({super.key});

  @override
  State<DashboardPage> createState() => _DashboardPageState();
}

class _DashboardPageState extends State<DashboardPage> {
  final _bucket = PageStorageBucket();
  DashboardApi? _api;
  Json? _snapshot;
  String? _problem;
  BoardView _view = BoardView.radial;
  BoardView _performance = BoardView.radial;
  DateTime _now = DateTime.now();
  DateTime _lastSelection = DateTime.now();
  Timer? _clock;
  Timer? _poller;
  bool _pollInProgress = false;
  bool _loading = true;
  bool _foreground = true;
  int _flipSeconds = 0;
  late final AppLifecycleListener _lifecycle;

  @override
  void initState() {
    super.initState();
    _lifecycle = AppLifecycleListener(
      onResume: () {
        _foreground = true;
        _poll();
      },
      onPause: () => _foreground = false,
    );
    _restore();
    _clock = Timer.periodic(const Duration(seconds: 1), (_) {
      if (!_foreground) return;
      setState(() {
        _now = DateTime.now();
        if (_snapshot != null &&
            _flipSeconds > 0 &&
            _view != BoardView.settings &&
            _now.difference(_lastSelection).inSeconds >= _flipSeconds) {
          _view = _view == BoardView.accounts
              ? _performance
              : BoardView.accounts;
          _lastSelection = _now;
        }
      });
    });
    _poller = Timer.periodic(const Duration(seconds: 3), (_) => _poll());
  }

  Future<void> _restore() async {
    try {
      final result = await Future.wait([
        DashboardApi.storage.read(key: DashboardApi.connectionKey),
        DashboardApi.storage.read(key: 'sysmon.flip'),
        DashboardApi.storage.read(key: 'sysmon.layout'),
      ]);
      if (!mounted) return;
      setState(() {
        final code = result.first;
        _api = code == null
            ? null
            : DashboardApi(DashboardConnection.fromCode(code));
        _flipSeconds = int.tryParse(result[1] ?? '') ?? 0;
        _performance = BoardView.values.firstWhere(
          (value) =>
              value.name == result[2] && value.index < BoardView.accounts.index,
          orElse: () => BoardView.radial,
        );
        _view = _api == null ? BoardView.settings : _performance;
        _loading = false;
      });
      await _poll();
    } catch (_) {
      if (mounted) {
        setState(() {
          _loading = false;
          _view = BoardView.settings;
          _problem = 'Could not load the saved connection.';
        });
      }
    }
  }

  Future<void> _poll() async {
    final api = _api;
    if (!_foreground || _pollInProgress || api == null) return;
    _pollInProgress = true;
    try {
      final value = await api.read('snapshot');
      if (!mounted || _api != api) return;
      setState(() {
        _snapshot = value;
        _problem = null;
      });
    } catch (_) {
      if (mounted && _api == api) {
        setState(() => _problem = 'SysMon server offline. Reconnecting…');
      }
    } finally {
      _pollInProgress = false;
    }
  }

  Future<void> _connect(String code) async {
    final next = DashboardApi(DashboardConnection.fromCode(code));
    try {
      final first = await next.read('snapshot');
      await DashboardApi.storage.write(
        key: DashboardApi.connectionKey,
        value: code.trim(),
      );
      if (!mounted) {
        next.close();
        return;
      }
      _api?.close();
      setState(() {
        _api = next;
        _snapshot = first;
        _problem = null;
      });
    } catch (_) {
      next.close();
      rethrow;
    }
  }

  Future<void> _disconnect() async {
    await DashboardApi.storage.delete(key: DashboardApi.connectionKey);
    if (!mounted) return;
    _api?.close();
    setState(() {
      _api = null;
      _snapshot = null;
      _problem = null;
    });
  }

  void _select(BoardView view) {
    setState(() {
      _view = view;
      _lastSelection = DateTime.now();
      if (view.index < BoardView.accounts.index) _performance = view;
    });
    if (view.index < BoardView.accounts.index) {
      unawaited(
        DashboardApi.storage
            .write(key: 'sysmon.layout', value: view.name)
            .catchError((_) {}),
      );
    }
  }

  void _setFlip(int seconds) {
    setState(() {
      _flipSeconds = seconds;
      _lastSelection = DateTime.now();
    });
    unawaited(
      DashboardApi.storage
          .write(key: 'sysmon.flip', value: '$seconds')
          .catchError((_) {}),
    );
  }

  List<Json> _rows(String key) => objects(_snapshot?[key])
      .map(
        (row) => _problem != null && row['status'] == 'live'
            ? {...row, 'status': 'stale'}
            : row,
      )
      .toList();

  @override
  void dispose() {
    _clock?.cancel();
    _poller?.cancel();
    _lifecycle.dispose();
    _api?.close();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final wide = MediaQuery.orientationOf(context) == Orientation.landscape;
    final machines = _rows('machines');
    final accounts = _rows('accounts');
    final status = _problem != null
        ? 'OFFLINE'
        : _snapshot != null
        ? 'CONNECTED'
        : 'CONNECTING';
    final statusColor = _problem != null
        ? red
        : _snapshot != null
        ? green
        : dim;
    final now = TimeOfDay.fromDateTime(_now);
    final date =
        '${_now.year}-${_now.month.toString().padLeft(2, '0')}-${_now.day.toString().padLeft(2, '0')}';
    final stamp =
        '$date  ${now.hour.toString().padLeft(2, '0')}:${now.minute.toString().padLeft(2, '0')}';
    final heading = Row(
      children: [
        Flexible(
          child: Text(
            'OPS · ${_view.title.toUpperCase()}',
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(
              fontWeight: FontWeight.w700,
              fontSize: 12,
              letterSpacing: 1,
            ),
          ),
        ),
        const SizedBox(width: 10),
        Icon(Icons.circle, size: 7, color: statusColor),
        const SizedBox(width: 4),
        Text(status, style: caption),
        const SizedBox(width: 10),
        Text(stamp, style: caption),
      ],
    );
    final controls = Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        for (final view in BoardView.values)
          Padding(
            padding: const EdgeInsets.only(left: 4),
            child: OutlinedButton(
              onPressed: () => _select(view),
              style: OutlinedButton.styleFrom(
                minimumSize: const Size(43, 40),
                padding: const EdgeInsets.symmetric(horizontal: 8),
                backgroundColor: _view == view ? green : Colors.transparent,
                foregroundColor: _view == view ? background : dim,
                side: BorderSide(color: _view == view ? green : line),
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(3),
                ),
              ),
              child: Text(view.short),
            ),
          ),
      ],
    );
    return Scaffold(
      body: SafeArea(
        child: CustomPaint(
          painter: const BoardBackground(),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 10,
                  vertical: 4,
                ),
                child: wide
                    ? Row(
                        children: [
                          Expanded(child: heading),
                          controls,
                        ],
                      )
                    : Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [heading, controls],
                      ),
              ),
              const Divider(height: 1, color: line),
              if (_problem != null && _view != BoardView.settings)
                Padding(
                  padding: const EdgeInsets.all(10),
                  child: Text(_problem!, style: const TextStyle(color: yellow)),
                ),
              Expanded(
                child: PageStorage(
                  bucket: _bucket,
                  child: _loading
                      ? const Center(child: CircularProgressIndicator())
                      : _view == BoardView.settings
                      ? SettingsScreen(
                          api: _api,
                          problem: _problem,
                          onConnect: _connect,
                          onDisconnect: _disconnect,
                          flipSeconds: _flipSeconds,
                          onFlipChanged: _setFlip,
                        )
                      : _snapshot == null
                      ? Center(
                          child: TextButton(
                            onPressed: () => _select(BoardView.settings),
                            child: const Text('Connect to a SysMon server'),
                          ),
                        )
                      : BoardGrid(
                          view: _view,
                          wide: wide,
                          items: _view == BoardView.accounts
                              ? [
                                  for (final a in accounts)
                                    AccountTile(
                                      a,
                                      _now,
                                      key: ValueKey(a['id']),
                                    ),
                                ]
                              : [
                                  for (final m in machines)
                                    MachineTile(
                                      m,
                                      _view,
                                      key: ValueKey(m['id']),
                                    ),
                                ],
                          footer:
                              _view == BoardView.accounts &&
                                  _snapshot?['usage'] is Json
                              ? UsageTotals({
                                  ..._snapshot!['usage'] as Json,
                                  if (_problem != null) 'status': 'stale',
                                })
                              : null,
                        ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
