import 'package:flutter/material.dart';

import 'account_board.dart';
import 'board.dart';
import 'dashboard_api.dart';

class SettingsScreen extends StatefulWidget {
  const SettingsScreen({
    super.key,
    required this.api,
    required this.problem,
    required this.servers,
    required this.searching,
    required this.onSelectServer,
    required this.flipSeconds,
    required this.onFlipChanged,
    required this.accountSort,
    required this.onSortChanged,
  });
  final DashboardApi? api;
  final String? problem;
  final List<DashboardConnection> servers;
  final bool searching;
  final ValueChanged<DashboardConnection> onSelectServer;
  final int flipSeconds;
  final ValueChanged<int> onFlipChanged;
  final AccountSort accountSort;
  final ValueChanged<AccountSort> onSortChanged;

  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen> {
  Json? _config;
  String? _message;
  bool _busy = false;
  String? _host;
  String? _vendor;

  @override
  void initState() {
    super.initState();
    if (widget.api != null) _load();
  }

  @override
  void didUpdateWidget(SettingsScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.api == widget.api) return;
    _config = null;
    if (widget.api != null) _load();
  }

  Future<void> _load() async {
    final api = widget.api;
    if (api == null) return;
    try {
      final value = await api.read('accounts');
      if (mounted && api == widget.api) setState(() => _config = value);
    } catch (error) {
      if (mounted && api == widget.api) setState(() => _message = '$error');
    }
  }

  Future<void> _perform(
    Future<void> Function() operation, {
    String? success,
  }) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _message = null;
    });
    try {
      await operation();
      if (mounted) setState(() => _message = success);
    } catch (error) {
      if (mounted) setState(() => _message = '$error');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _change(Json update) => _perform(() async {
    final result = await widget.api!.read('accounts', update);
    if (mounted) setState(() => _config = result);
  });

  Future<void> _rename(Json account) async {
    var name = account['label'] as String? ?? '';
    final changed = await showDialog<String>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('Account label'),
        content: TextFormField(
          initialValue: name,
          maxLength: 80,
          onChanged: (value) => name = value,
          autofocus: true,
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text('Cancel'),
          ),
          TextButton(
            onPressed: () => Navigator.pop(context, name),
            child: const Text('Save'),
          ),
        ],
      ),
    );
    if (changed != null && mounted) {
      await _change({
        'action': 'update',
        'id': account['id'],
        'label': changed,
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final config = _config;
    final api = widget.api;
    final selected = api?.connection;
    final servers = {for (final server in widget.servers) server.key: server};
    if (selected != null) servers.putIfAbsent(selected.key, () => selected);
    final hosts = objects(config?['hosts']);
    final vendors = (config?['vendors'] as List? ?? []).whereType<String>();
    return ListView(
      key: const PageStorageKey('settings'),
      padding: const EdgeInsets.all(14),
      children: [
        const Text(
          'SYSMON SERVER',
          style: TextStyle(fontWeight: FontWeight.w700),
        ),
        const SizedBox(height: 10),
        DropdownButtonFormField<String>(
          key: ValueKey(selected?.key),
          initialValue: selected?.key,
          isExpanded: true,
          decoration: const InputDecoration(labelText: 'SysMon server'),
          hint: Text(
            widget.searching
                ? 'Looking for servers…'
                : servers.isEmpty
                ? 'No nearby servers'
                : 'Choose a server',
          ),
          items: [
            for (final server in servers.values)
              DropdownMenuItem(
                value: server.key,
                child: Text(server.label, overflow: TextOverflow.ellipsis),
              ),
          ],
          onChanged: servers.isEmpty || _busy
              ? null
              : (key) {
                  final server = servers[key];
                  if (server != null) widget.onSelectServer(server);
                },
        ),
        if (widget.problem != null)
          Text(widget.problem!, style: const TextStyle(color: yellow)),
        if (_message != null)
          Text(_message!, style: const TextStyle(color: yellow)),
        const Divider(),
        DropdownButtonFormField<int>(
          initialValue: widget.flipSeconds,
          decoration: const InputDecoration(labelText: 'Auto-flip interval'),
          items: [
            for (final seconds in [0, 5, 10, 15, 30, 60])
              DropdownMenuItem(
                value: seconds,
                child: Text(seconds == 0 ? 'Off' : '$seconds seconds'),
              ),
          ],
          onChanged: (seconds) {
            if (seconds != null) widget.onFlipChanged(seconds);
          },
        ),
        const SizedBox(height: 16),
        DropdownButtonFormField<AccountSort>(
          initialValue: widget.accountSort,
          isExpanded: true,
          decoration: const InputDecoration(
            labelText: 'AI account order',
            helperText: 'Tap the active AI tab to switch order.',
          ),
          items: [
            for (final sort in AccountSort.values)
              DropdownMenuItem(value: sort, child: Text(sort.label)),
          ],
          onChanged: (sort) {
            if (sort != null) widget.onSortChanged(sort);
          },
        ),
        if (api != null) ...[
          const Divider(),
          const Text(
            'ACCOUNT MANAGEMENT',
            style: TextStyle(fontWeight: FontWeight.w700),
          ),
          if (config == null)
            TextButton(
              onPressed: _busy ? null : _load,
              child: const Text('Load accounts'),
            ),
          if (config != null) ...[
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Account polling'),
              value: config['collecting'] == true,
              onChanged: _busy
                  ? null
                  : (enabled) =>
                        _change({'action': 'service', 'collecting': enabled}),
            ),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Import T3 Code accounts and usage'),
              subtitle: Text(
                config['t3Enabled'] == true
                    ? '${config['t3Status']}'
                    : 'Disabled',
              ),
              value: config['t3Enabled'] == true,
              onChanged: _busy
                  ? null
                  : (enabled) =>
                        _change({'action': 'service', 't3Enabled': enabled}),
            ),
            Wrap(
              spacing: 8,
              children: [
                TextButton(
                  onPressed: _busy
                      ? null
                      : () => _perform(() async {
                          await api.read('refresh', {});
                        }, success: 'Refresh requested'),
                  child: const Text('Refresh readings'),
                ),
                TextButton(
                  onPressed: _busy ? null : _load,
                  child: const Text('Reload account list'),
                ),
              ],
            ),
            for (final account in [
              ...objects(config['discovered']),
              ...objects(config['manual']),
            ])
              ListTile(
                contentPadding: EdgeInsets.zero,
                leading: Checkbox(
                  value: account['enabled'] == true,
                  onChanged: _busy
                      ? null
                      : (enabled) => _change({
                          'action': 'update',
                          'id': account['id'],
                          'enabled': enabled,
                        }),
                ),
                title: Text('${account['label'] ?? account['vendor']}'),
                subtitle: Text(
                  '${account['host']} · ${account['source'] ?? 'Host probe'}',
                ),
                onTap: _busy ? null : () => _rename(account),
                trailing: account['source'] != null
                    ? null
                    : IconButton(
                        tooltip:
                            'Remove ${account['vendor']} on ${account['host']}',
                        onPressed: _busy
                            ? null
                            : () => _change({
                                'action': 'remove',
                                'id': account['id'],
                              }),
                        icon: const Icon(Icons.delete_outline),
                      ),
              ),
            const Divider(),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                SizedBox(
                  width: 165,
                  child: DropdownButtonFormField<String>(
                    initialValue: _host,
                    decoration: const InputDecoration(labelText: 'Host'),
                    items: [
                      for (final host in hosts)
                        DropdownMenuItem(
                          value: host['id'] as String,
                          child: Text('${host['name']}'),
                        ),
                    ],
                    onChanged: (host) => setState(() => _host = host),
                  ),
                ),
                SizedBox(
                  width: 165,
                  child: DropdownButtonFormField<String>(
                    initialValue: _vendor,
                    decoration: const InputDecoration(labelText: 'Provider'),
                    items: [
                      for (final vendor in vendors)
                        DropdownMenuItem(value: vendor, child: Text(vendor)),
                    ],
                    onChanged: (vendor) => setState(() => _vendor = vendor),
                  ),
                ),
                TextButton(
                  onPressed: _host == null || _vendor == null || _busy
                      ? null
                      : () => _change({
                          'action': 'add',
                          'host': _host,
                          'vendor': _vendor,
                        }),
                  child: const Text('Add account'),
                ),
              ],
            ),
          ],
        ],
      ],
    );
  }
}
