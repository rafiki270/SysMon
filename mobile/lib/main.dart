import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:nsd/nsd.dart' as nsd;

import 'account_board.dart';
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
  AccountSort _accountSort = AccountSort.provider;
  static const _sortKey = 'sysmon.accountSort';
  static const _machineOrderKey = 'sysmon.machineOrder';
  List<String> _machineOrder = const [];
  String? _serverMachineOrderKey;
  int _orderVersion = 0;
  bool _savingOrder = false;
  bool _dragging = false;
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
        if (!_dragging &&
            _snapshot != null &&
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

  List<String> _parseOrder(dynamic raw) {
    if (raw is String) {
      try {
        return _parseOrder(jsonDecode(raw));
      } catch (_) {
        return const [];
      }
    }
    if (raw is! List) return const [];
    final seen = <String>{};
    final out = <String>[];
    for (final item in raw) {
      if (item is String && item.isNotEmpty && seen.add(item)) out.add(item);
    }
    return out;
  }

  Future<void> _restore() async {
    final result = await Future.wait([
      DashboardApi.storage.read(key: DashboardApi.selectionKey),
      DashboardApi.storage.read(key: DashboardApi.previousSelectionKey),
      DashboardApi.storage.read(key: 'sysmon.flip'),
      DashboardApi.storage.read(key: 'sysmon.layout'),
      DashboardApi.storage.read(key: _sortKey),
      DashboardApi.storage.read(key: _machineOrderKey),
    ]).catchError((_) => <String?>[null, null, null, null, null, null]);
    if (!mounted) return;
    final saved =
        DashboardConnection.saved(result[0]) ??
        DashboardConnection.legacy(result[1]);
    setState(() {
      _api = saved == null ? null : DashboardApi(saved);
      _flipSeconds = int.tryParse(result[2] ?? '') ?? 0;
      _accountSort = AccountSort.values.firstWhere(
        (sort) => sort.name == result[4],
        orElse: () => AccountSort.provider,
      );
      _machineOrder = _parseOrder(result[5]);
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
    final version = _orderVersion;
    try {
      final value = await api.read('snapshot');
      if (!mounted || _api != api) return;
      final serverOrder = _parseOrder(value['machineOrder']);
      final serverKey = serverOrder.isEmpty ? null : jsonEncode(serverOrder);
      final adoptOrder =
          serverKey != null &&
          version == _orderVersion &&
          !_savingOrder &&
          serverKey != _serverMachineOrderKey;
      setState(() {
        _snapshot = value;
        _problem = null;
        if (adoptOrder) {
          _serverMachineOrderKey = serverKey;
          _machineOrder = serverOrder;
        }
      });
      if (adoptOrder) {
        unawaited(
          DashboardApi.storage
              .write(key: _machineOrderKey, value: serverKey)
              .catchError((_) {}),
        );
      }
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
    if (view == BoardView.accounts && view == _view) {
      _setAccountSort(
        _accountSort == AccountSort.provider
            ? AccountSort.reset
            : AccountSort.provider,
      );
      return;
    }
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

  void _setAccountSort(AccountSort sort) {
    setState(() {
      _accountSort = sort;
      _lastSelection = DateTime.now();
    });
    unawaited(
      DashboardApi.storage
          .write(key: _sortKey, value: sort.name)
          .catchError((_) {}),
    );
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

  void _reorderMachines(List<Json> rawMachines, int oldIndex, int newIndex) {
    final displayed = orderedMachines(rawMachines, _machineOrder, _now);
    if (oldIndex < 0 || oldIndex >= displayed.length) return;
    final movedId = displayed[oldIndex]['id'];
    if (movedId is! String || movedId.isEmpty) return;
    final nextOrder = reorderMachineOrder(
      rawMachines,
      _machineOrder,
      movedId,
      newIndex,
      _now,
    );
    if (listEquals(nextOrder, _machineOrder)) return;
    final encoded = jsonEncode(nextOrder);
    final version = ++_orderVersion;
    setState(() {
      _machineOrder = nextOrder;
      _serverMachineOrderKey = encoded;
      _savingOrder = true;
      _lastSelection = DateTime.now();
    });
    unawaited(
      DashboardApi.storage
          .write(key: _machineOrderKey, value: encoded)
          .catchError((_) {}),
    );
    final api = _api;
    if (api == null) {
      _savingOrder = false;
      return;
    }
    unawaited(
      api
          .read('accounts', {'action': 'machineOrder', 'order': nextOrder})
          .catchError((_) => <String, dynamic>{})
          .whenComplete(() {
            if (mounted && _orderVersion == version) _savingOrder = false;
          }),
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
    final sortedMachines = orderedMachines(machines, _machineOrder, _now);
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
    final width = MediaQuery.sizeOf(context).width;
    final singleLine = wide && width >= 720;
    final byReset = _accountSort == AccountSort.reset;
    final title = _view == BoardView.accounts && byReset
        ? _accountSort.label
        : _view.title;
    final heading = Row(
      children: [
        Expanded(
          child: Text(
            'OPS · ${title.toUpperCase()}',
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(
              fontWeight: FontWeight.w700,
              fontSize: 13,
              letterSpacing: 1,
            ),
          ),
        ),
        const SizedBox(width: 10),
        Icon(Icons.circle, size: 7, color: statusColor),
        const SizedBox(width: 4),
        Text(status, style: caption),
        if (width >= 600) ...[
          const SizedBox(width: 12),
          Text(stamp, style: caption),
          const SizedBox(width: 12),
        ],
      ],
    );
    final controls = Row(
      spacing: 6,
      children: [
        for (final view in BoardView.values)
          Expanded(
            child: OutlinedButton(
              onPressed: () => _select(view),
              style: OutlinedButton.styleFrom(
                minimumSize: const Size(0, 36),
                padding: EdgeInsets.zero,
                backgroundColor: _view == view ? green : Colors.transparent,
                foregroundColor: _view == view ? background : dim,
                side: BorderSide(color: _view == view ? green : line),
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(3),
                ),
              ),
              child: FittedBox(
                fit: BoxFit.scaleDown,
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(view.short),
                    if (view == BoardView.accounts && byReset) ...[
                      const SizedBox(width: 4),
                      const Icon(
                        Icons.schedule,
                        size: 14,
                        semanticLabel: 'Reset soonest',
                      ),
                    ],
                  ],
                ),
              ),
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
                  horizontal: 16,
                  vertical: 6,
                ),
                child: singleLine
                    ? Row(
                        children: [
                          Expanded(child: heading),
                          SizedBox(width: 272, child: controls),
                        ],
                      )
                    : Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          const SizedBox(height: 4),
                          heading,
                          const SizedBox(height: 5),
                          controls,
                        ],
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
                          accountSort: _accountSort,
                          onSortChanged: _setAccountSort,
                        )
                      : _snapshot == null
                      ? Center(
                          child: TextButton(
                            onPressed: () => _select(BoardView.settings),
                            child: const Text('Connect to a SysMon server'),
                          ),
                        )
                      : _view == BoardView.accounts
                      ? AccountBoard(
                          sort: _accountSort,
                          accounts: accounts,
                          machines: machines,
                          now: _now,
                          usage: _snapshot?['usage'] is Json
                              ? {
                                  ..._snapshot!['usage'] as Json,
                                  if (_problem != null) 'status': 'stale',
                                }
                              : null,
                        )
                      : BoardGrid(
                          view: _view,
                          wide: wide,
                          onReorder: (oldIndex, newIndex) =>
                              _reorderMachines(machines, oldIndex, newIndex),
                          onDragStateChanged: (dragging) => setState(() {
                            _dragging = dragging;
                            _lastSelection = DateTime.now();
                          }),
                          items: [
                            for (final m in sortedMachines)
                              MachineTile(
                                m,
                                _view,
                                now: _now,
                                key: ValueKey('${m['id']}'),
                              ),
                          ],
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
