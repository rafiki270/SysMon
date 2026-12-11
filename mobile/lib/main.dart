import 'dart:async';

import 'package:flutter/material.dart';
import 'package:nsd/nsd.dart' as nsd;

import 'board.dart';
import 'dashboard_api.dart';
import 'dashboard_discovery.dart';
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
  DashboardApi? _polling;
  Future<void> _saveSelection = Future.value();
  nsd.Discovery? _discovery;
  List<DashboardConnection> _servers = [];
  Timer? _discoveryTimer;
  bool _searching = true;
  bool _startingDiscovery = false;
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
        if (!_loading && _discovery == null) unawaited(_browse());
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
    final result = await Future.wait([
      DashboardApi.storage.read(key: DashboardApi.selectionKey),
      DashboardApi.storage.read(key: DashboardApi.previousSelectionKey),
      DashboardApi.storage.read(key: 'sysmon.flip'),
      DashboardApi.storage.read(key: 'sysmon.layout'),
    ]).catchError((_) => <String?>[null, null, null, null]);
    if (!mounted) return;
    final saved =
        DashboardConnection.saved(result[0]) ??
        DashboardConnection.legacy(result[1]);
    setState(() {
      _api = saved == null ? null : DashboardApi(saved);
      _flipSeconds = int.tryParse(result[2] ?? '') ?? 0;
      _performance = BoardView.values.firstWhere(
        (value) =>
            value.name == result[3] && value.index < BoardView.accounts.index,
        orElse: () => BoardView.radial,
      );
      _view = _api == null ? BoardView.settings : _performance;
      _loading = false;
    });
    if (saved != null && result[0] == null) unawaited(_remember(saved));
    unawaited(_poll());
    unawaited(_browse());
  }

  Future<void> _browse() async {
    if (_startingDiscovery || _discovery != null) return;
    _startingDiscovery = true;
    try {
      final discovery = await nsd.startDiscovery(dashboardServiceType);
      if (!mounted) {
        await nsd.stopDiscovery(discovery);
        return;
      }
      _discovery = discovery;
      discovery.addListener(_serversChanged);
      _discoveryTimer = Timer(const Duration(seconds: 2), () {
        if (!mounted) return;
        setState(() => _searching = false);
        _serversChanged();
      });
      _serversChanged();
    } catch (_) {
      if (mounted) setState(() => _searching = false);
    } finally {
      _startingDiscovery = false;
    }
  }

  void _serversChanged() {
    if (!mounted) return;
    final servers = <String, DashboardConnection>{};
    for (final advertisement in _discovery?.services ?? <nsd.Service>[]) {
      final server = discoveredServer(advertisement);
      if (server != null) servers[server.key] = server;
    }
    setState(
      () =>
          _servers = servers.values.toList()
            ..sort((a, b) => a.name.compareTo(b.name)),
    );
    if (_searching) return;
    final current = _api?.connection;
    final selected = discoverSelection(current, _servers);
    if (selected == null || selected.serialize() == current?.serialize()) {
      return;
    }
    _connect(selected, showBoard: current == null);
  }

  Future<void> _poll() async {
    final api = _api;
    if (!_foreground || api == null || _polling == api) return;
    _polling = api;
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
      if (_polling == api) _polling = null;
    }
  }

  Future<void> _remember(DashboardConnection server) {
    _saveSelection = _saveSelection.then((_) async {
      try {
        await DashboardApi.storage.write(
          key: DashboardApi.selectionKey,
          value: server.serialize(),
        );
        await DashboardApi.storage.delete(
          key: DashboardApi.previousSelectionKey,
        );
      } catch (_) {
        if (mounted && _api?.connection == server) {
          setState(() => _problem = 'Could not save this server selection.');
        }
      }
    });
    return _saveSelection;
  }

  void _connect(DashboardConnection server, {bool showBoard = false}) {
    _api?.close();
    setState(() {
      _api = DashboardApi(server);
      _snapshot = null;
      _problem = null;
      if (showBoard) _view = _performance;
    });
    unawaited(_remember(server));
    unawaited(_poll());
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
    _discoveryTimer?.cancel();
    final discovery = _discovery;
    if (discovery != null) {
      discovery.removeListener(_serversChanged);
      unawaited(nsd.stopDiscovery(discovery).catchError((_) {}));
    }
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
                          servers: _servers,
                          searching: _searching,
                          onSelectServer: _connect,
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
