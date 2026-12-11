import 'package:flutter/material.dart' hide Badge;
import 'package:flutter_staggered_grid_view/flutter_staggered_grid_view.dart';

import 'board.dart';
import 'dashboard_api.dart';

const _providers = ['codex', 'claude', 'gemini', 'kimi', 'glm', 'grok'];

String _provider(Json account) {
  final vendor = (account['vendor'] ?? account['label'] ?? '').toString();
  return switch (vendor.trim().toLowerCase()) {
    'antigravity' => 'gemini',
    'claude (glm)' || 'claude code (glm)' || 'glm coding plan' => 'glm',
    'kimi code' => 'kimi',
    'claude code' => 'claude',
    final other => other,
  };
}

String _displayName(Json account) {
  final label = (account['label'] ?? account['vendor'] ?? 'Account').toString();
  return switch (label.toLowerCase()) {
    'claude (glm)' || 'claude code (glm)' || 'glm coding plan' => 'GLM',
    'antigravity' => 'Gemini',
    'kimi code' => 'Kimi',
    'grok build (legacy acp)' => 'Grok',
    _ => label,
  };
}

List<Json> orderedAccounts(List<Json> accounts) {
  final groups = {for (final provider in _providers) provider: <Json>[]};
  final others = <Json>[];
  for (final account in accounts) {
    (groups[_provider(account)] ?? others).add(account);
  }
  return [...groups.values.expand((group) => group), ...others];
}

String _windowName(Json window) {
  final label = (window['label'] as String? ?? 'Quota').trim();
  final normalized = label
      .toLowerCase()
      .replaceAll('_', ' ')
      .replaceFirst(
        RegExp(r'^(codex|claude|gemini|kimi|glm|grok|muse)\s*·\s*'),
        '',
      );
  if (normalized.contains('fable')) return 'Fable';
  return switch (normalized) {
    'weekly' || 'seven day' || '7d' => 'Weekly',
    '5h' || '5 hours' || 'five hour' || 'five hours' => '5h',
    'monthly' || 'monthly total' || 'month total' => 'Monthly',
    'monthly coding' || 'month code' => 'Monthly coding',
    _ => label,
  };
}

// The API sends both T3 window names and the host collector's labels.
List<Json> _windows(Json account) {
  final gemini = _provider(account) == 'gemini';
  final windows = objects(account['windows']).where((window) {
    final label = (window['label'] as String? ?? '').toLowerCase();
    if (label.contains('opus')) return false;
    return !gemini || !RegExp(r'claude|gpt').hasMatch(label);
  });
  int rank(Json window) => switch (_windowName(window)) {
    'Weekly' || 'Monthly' => 0,
    '5h' => 1,
    'Fable' => 2,
    _ => window['main'] == true ? 0 : 3,
  };
  final ranked = windows.indexed.toList()
    ..sort((a, b) {
      final byWindow = rank(a.$2).compareTo(rank(b.$2));
      return byWindow == 0 ? a.$1.compareTo(b.$1) : byWindow;
    });
  return [for (final entry in ranked) entry.$2];
}

num? _remaining(Json window) =>
    window['used'] is num ? 100 - (window['used'] as num).clamp(0, 100) : null;

class AccountBoard extends StatelessWidget {
  const AccountBoard({
    super.key,
    required this.accounts,
    required this.machines,
    required this.now,
    this.usage,
  });

  final List<Json> accounts;
  final List<Json> machines;
  final DateTime now;
  final Json? usage;

  @override
  Widget build(BuildContext context) {
    final hosts = {
      for (final machine in machines)
        machine['id']: [
          if (machine['os'] == 'MAC') 'Mac',
          machine['name'] ?? machine['id'],
        ].join(' · '),
    };
    final sorted = orderedAccounts(accounts);
    final counts = <(String, String), int>{};
    for (final account in sorted) {
      final key = (_displayName(account), account['host'] as String? ?? '');
      counts[key] = (counts[key] ?? 0) + 1;
    }

    String location(Json account) {
      final id = account['host'] as String? ?? '';
      final source = account['source'];
      final repeated = counts[(_displayName(account), id)]! > 1;
      return [
        hosts[id] ?? id,
        if (repeated && source is String && source.isNotEmpty) source,
      ].join(' · ');
    }

    return LayoutBuilder(
      builder: (context, box) {
        final width = box.maxWidth / MediaQuery.textScalerOf(context).scale(1);
        final columns = switch (width) {
          < 340 => 1,
          < 700 => 2,
          < 980 => 3,
          < 1220 => 4,
          _ => 5,
        };
        return ListView(
          key: const PageStorageKey(BoardView.accounts),
          padding: const EdgeInsets.all(10),
          children: [
            if (sorted.isNotEmpty)
              StaggeredGrid.count(
                crossAxisCount: columns,
                mainAxisSpacing: 10,
                crossAxisSpacing: 10,
                children: [
                  for (final account in sorted)
                    StaggeredGridTile.fit(
                      key: ValueKey(account['id']),
                      crossAxisCellCount: _provider(account) == 'claude'
                          ? 2
                          : 1,
                      child: AccountTile(account, now, host: location(account)),
                    ),
                ],
              ),
            if (usage != null) UsageTotals(usage!),
          ],
        );
      },
    );
  }
}

const _info = TextStyle(fontSize: 11, color: dim, height: 1.35);

class AccountTile extends StatelessWidget {
  const AccountTile(this.data, this.now, {super.key, required this.host});
  final Json data;
  final DateTime now;
  final String host;

  @override
  Widget build(BuildContext context) {
    final windows = _windows(data);
    final maxGauges = _provider(data) == 'claude' ? 3 : 2;
    final status = data['status'] as String? ?? 'unavailable';
    final plan = data['plan'] as String?;
    final message = data['message'] as String?;
    return Container(
      decoration: BoxDecoration(
        color: panel,
        border: Border.all(color: line),
        borderRadius: BorderRadius.circular(10),
      ),
      padding: const EdgeInsets.all(12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Wrap(
            spacing: 6,
            runSpacing: 3,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              Text(
                _displayName(data).toUpperCase(),
                style: const TextStyle(
                  fontWeight: FontWeight.w700,
                  letterSpacing: .6,
                ),
              ),
              if (plan != null && plan.isNotEmpty)
                Text(plan.toUpperCase(), style: _info.copyWith(color: green)),
              if (status != 'live') Badge(status),
            ],
          ),
          const SizedBox(height: 2),
          Text(host, style: _info),
          if (windows.isNotEmpty) ...[
            const SizedBox(height: 14),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                for (final window in windows.take(maxGauges))
                  Expanded(child: _QuotaGauge(window, now)),
              ],
            ),
            for (final window in windows.skip(maxGauges))
              Padding(
                padding: const EdgeInsets.only(top: 10),
                child: Wrap(
                  spacing: 6,
                  children: [
                    Text(_windowName(window), style: _info),
                    Text(
                      '${metric(_remaining(window))} left',
                      style: _info.copyWith(
                        color: quotaColor(_remaining(window)),
                      ),
                    ),
                    if (window['resetAt'] is num)
                      Text(
                        'Resets in ${countdown(window['resetAt'], now)}',
                        style: _info,
                      ),
                  ],
                ),
              ),
          ],
          if (windows.isEmpty || status != 'live' && message != null)
            Padding(
              padding: const EdgeInsets.only(top: 10),
              child: Text(message ?? 'No quota reading', style: _info),
            ),
        ],
      ),
    );
  }
}

class _QuotaGauge extends StatelessWidget {
  const _QuotaGauge(this.window, this.now);
  final Json window;
  final DateTime now;

  @override
  Widget build(BuildContext context) {
    final left = _remaining(window);
    final reset = countdown(window['resetAt'], now);
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        Gauge(label: 'LEFT', value: left, color: quotaColor(left)),
        const SizedBox(height: 8),
        Text(
          _windowName(window),
          textAlign: TextAlign.center,
          style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 12),
        ),
        if (window['resetAt'] is num)
          Padding(
            padding: const EdgeInsets.only(top: 3),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                const Icon(Icons.schedule, color: dim, size: 11),
                const SizedBox(width: 3),
                Flexible(
                  child: Text(
                    reset,
                    semanticsLabel: 'Resets in $reset',
                    style: _info,
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }
}
