import 'package:flutter/material.dart' hide Badge;
import 'package:flutter_staggered_grid_view/flutter_staggered_grid_view.dart';

import 'board.dart';
import 'dashboard_api.dart';

const _providers = ['codex', 'claude', 'gemini', 'kimi', 'glm', 'grok'];

enum AccountSort {
  provider('Provider order'),
  reset('Reset soonest');

  const AccountSort(this.label);
  final String label;
}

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
    if (window['used'] is! num) return false;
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

// Rank only the quotas the user can see. Once a reset passes, the next
// future window takes over even if the host hasn't sent a new reading yet.
num _nextReset(List<Json> windows, DateTime now) {
  num earliest = double.infinity;
  for (final window in windows) {
    final reset = window['resetAt'];
    if (reset is num &&
        reset > now.millisecondsSinceEpoch &&
        reset < earliest) {
      earliest = reset;
    }
  }
  return earliest;
}

class AccountBoard extends StatelessWidget {
  const AccountBoard({
    super.key,
    required this.accounts,
    required this.machines,
    required this.now,
    this.sort = AccountSort.provider,
    this.usage,
  });

  final List<Json> accounts;
  final List<Json> machines;
  final DateTime now;
  final AccountSort sort;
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
    final sorted = [
      for (final (index, account) in orderedAccounts(accounts).indexed)
        (index: index, account: account, windows: _windows(account)),
    ];
    if (sort == AccountSort.reset) {
      final resets = [for (final row in sorted) _nextReset(row.windows, now)];
      sorted.sort((a, b) {
        final byTime = resets[a.index].compareTo(resets[b.index]);
        return byTime != 0 ? byTime : a.index.compareTo(b.index);
      });
    }
    final counts = <(String, String), int>{};
    for (final account in accounts) {
      final key = (_displayName(account), account['host'] as String? ?? '');
      counts[key] = (counts[key] ?? 0) + 1;
    }

    String location(Json account) {
      final id = account['host'] as String? ?? '';
      final linkedHosts = (account['hosts'] as List? ?? []).whereType<String>();
      if (linkedHosts.length > 1) {
        return linkedHosts.map((host) => hosts[host] ?? host).join(' · ');
      }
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
        final tiles = [
          for (final row in sorted)
            AccountTile(
              row.account,
              now,
              windows: row.windows,
              host: location(row.account),
              key: ValueKey(row.account['id']),
            ),
        ];
        final active = tiles.where((tile) => !tile.needsSignIn).toList();
        final signedOut = tiles.where((tile) => tile.needsSignIn).toList();
        Widget grid(List<AccountTile> cards) {
          // With mixed card widths, masonry can place a later card above an
          // earlier one. Use rows for reset order when a card spans columns.
          if (sort == AccountSort.reset &&
              columns > 2 &&
              cards.any((tile) => tile.span > 1)) {
            return Wrap(
              spacing: 10,
              runSpacing: 10,
              children: [
                for (final card in cards)
                  SizedBox(
                    width: (box.maxWidth - 10) / columns * card.span - 10,
                    child: card,
                  ),
              ],
            );
          }
          return StaggeredGrid.count(
            crossAxisCount: columns,
            mainAxisSpacing: 10,
            crossAxisSpacing: 10,
            children: [
              for (final card in cards)
                StaggeredGridTile.fit(
                  key: card.key,
                  crossAxisCellCount: columns == 1 ? 1 : card.span,
                  child: card,
                ),
            ],
          );
        }

        return ListView(
          key: PageStorageKey(sort),
          padding: const EdgeInsets.all(10),
          children: [
            if (active.isNotEmpty) grid(active),
            if (active.isNotEmpty && signedOut.isNotEmpty)
              const SizedBox(height: 10),
            if (signedOut.isNotEmpty) grid(signedOut),
            if (usage != null) UsageTotals(usage!),
          ],
        );
      },
    );
  }
}

const _info = TextStyle(fontSize: 11, color: dim, height: 1.35);

class AccountTile extends StatelessWidget {
  const AccountTile(
    this.data,
    this.now, {
    super.key,
    required this.host,
    required this.windows,
  });
  final Json data;
  final DateTime now;
  final String host;
  final List<Json> windows;
  bool get needsSignIn => data['status'] == 'auth';
  int get gaugeLimit => _provider(data) == 'kimi' ? 2 : 3;
  int get span => gaugeLimit > 2 && windows.length > 2 ? 2 : 1;

  @override
  Widget build(BuildContext context) {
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
                for (final window in windows.take(gaugeLimit))
                  Expanded(child: _QuotaGauge(window, now)),
              ],
            ),
            for (final window in windows.skip(gaugeLimit))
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
