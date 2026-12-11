import 'dart:math' as math;

import 'package:flutter/material.dart';

import 'dashboard_api.dart';

const background = Color(0xff0a0d0b);
const panel = Color(0xff111711);
const line = Color(0xff1f2a22);
const ink = Color(0xffe6ece7);
const dim = Color(0xff8a9a8f);
const green = Color(0xff3fc48a);
const yellow = Color(0xffe8a838);
const red = Color(0xffe05a4f);
const blue = Color(0xff5aa9e6);

enum BoardView {
  radial('1a', 'Stat board'),
  bars('1b', 'Stat board'),
  numerals('1c', 'Stat board'),
  accounts('AI', 'AI accounts'),
  settings('SET', 'Settings');

  const BoardView(this.short, this.title);
  final String short;
  final String title;
}

String metric(dynamic value) => value is num ? '${value.round()}%' : '—';

String uptime(dynamic seconds) {
  if (seconds is! num || seconds < 0) return '';
  final d = Duration(seconds: seconds.toInt());
  if (d.inDays > 0) return '${d.inDays}d ${d.inHours % 24}h';
  return '${d.inHours}h ${d.inMinutes % 60}m';
}

String countdown(dynamic value, DateTime now) {
  if (value is! num) return '—';
  final left = Duration(
    milliseconds: math.max(0, value.toInt() - now.millisecondsSinceEpoch),
  );
  if (left.inDays > 0) return '${left.inDays}d ${left.inHours % 24}h';
  return '${left.inHours}h ${left.inMinutes % 60}m';
}

Color loadColor(dynamic value) => value is! num
    ? dim
    : value >= 90
    ? red
    : value >= 75
    ? yellow
    : green;
Color quotaColor(num? value) => value == null
    ? dim
    : value < 15
    ? red
    : value < 35
    ? yellow
    : green;
double? fill(dynamic value) =>
    value is num ? value.clamp(0, 100).toDouble() / 100 : null;

class BoardGrid extends StatelessWidget {
  const BoardGrid({
    super.key,
    required this.view,
    required this.wide,
    required this.items,
    required this.footer,
  });

  final BoardView view;
  final bool wide;
  final List<Widget> items;
  final Widget? footer;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, box) {
      final columns = !wide
          ? 1
          : view == BoardView.accounts
          ? (box.maxWidth >= 780 ? 3 : 2)
          : view == BoardView.bars && box.maxWidth >= 780
          ? 4
          : 2;
      final rows = (items.length / columns).ceil();
      final minHeight = switch (view) {
        BoardView.bars => 220.0,
        BoardView.accounts => 168.0,
        _ => 105.0,
      };
      final rowHeight = wide && rows != 0
          ? math.max(minHeight, box.maxHeight / rows)
          : minHeight;
      return ListView(
        key: PageStorageKey(view),
        children: [
          for (var start = 0; start < items.length; start += columns)
            IntrinsicHeight(
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (var col = 0; col < columns; col++)
                    Expanded(
                      child: ConstrainedBox(
                        constraints: BoxConstraints(minHeight: rowHeight),
                        child: start + col < items.length
                            ? DecoratedBox(
                                decoration: const BoxDecoration(
                                  border: Border(
                                    right: BorderSide(color: line),
                                    bottom: BorderSide(color: line),
                                  ),
                                ),
                                child: Padding(
                                  padding: const EdgeInsets.all(12),
                                  child: items[start + col],
                                ),
                              )
                            : const SizedBox(),
                      ),
                    ),
                ],
              ),
            ),
          ?footer,
        ],
      );
    },
  );
}

class Badge extends StatelessWidget {
  const Badge(this.status, {super.key});
  final String status;

  @override
  Widget build(BuildContext context) {
    if (status == 'live') return const SizedBox.shrink();
    final color = status == 'offline'
        ? red
        : status == 'stale' || status == 'auth'
        ? yellow
        : dim;
    return Chip(
      label: Text(
        status.toUpperCase(),
        style: TextStyle(fontSize: 9, color: color, letterSpacing: 1),
      ),
      backgroundColor: color.withValues(alpha: .10),
      visualDensity: VisualDensity.compact,
      padding: EdgeInsets.zero,
      side: BorderSide.none,
    );
  }
}

class MachineTile extends StatelessWidget {
  const MachineTile(this.data, this.view, {super.key});
  final Json data;
  final BoardView view;

  @override
  Widget build(BuildContext context) {
    final osIcon = switch (data['os']) {
      'MAC' => Icons.apple,
      'WINDOWS' => Icons.window_outlined,
      _ => Icons.computer,
    };
    final identity = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        Row(
          children: [
            Icon(osIcon, size: 17, color: ink),
            const SizedBox(width: 6),
            Expanded(
              child: Text(
                (data['name'] as String? ?? data['id'] as String).toUpperCase(),
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontWeight: FontWeight.w700),
              ),
            ),
          ],
        ),
        Text(
          data['address'] as String? ?? '',
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: caption,
        ),
        if (data['cores'] != null)
          Text('${data['cores']} CPU cores', style: caption),
        Text(uptime(data['uptime']), style: caption),
        Badge(data['status'] as String? ?? 'connecting'),
      ],
    );
    final readings = [
      const SizedBox(width: 4),
      Expanded(
        child: Stat(
          'MEM',
          data['mem'],
          data['memUsed'] is num && data['memTotal'] is num
              ? '${data['memUsed']} / ${data['memTotal']} GB'
              : null,
          detail: data['vram'] is num ? 'VRAM ${metric(data['vram'])}' : null,
        ),
      ),
      Expanded(
        child: Stat(
          'DISK',
          data['disk'],
          data['diskFree'] is num ? '${data['diskFree']} GB free' : null,
        ),
      ),
    ];
    if (view == BoardView.bars) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          identity,
          Meter('CPU', data['cpu'], color: loadColor(data['cpu'])),
          Meter('GPU', data['gpu'], color: blue),
          Row(children: readings),
          if (data['topProc'] is String)
            Text(
              '${data['topProc']}  ${metric(data['topPct'])}',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: caption,
            ),
        ],
      );
    }
    return Row(
      children: [
        Expanded(flex: 3, child: identity),
        if (view == BoardView.radial) ...[
          Expanded(
            flex: 2,
            child: Gauge(
              label: 'CPU',
              value: data['cpu'],
              color: loadColor(data['cpu']),
            ),
          ),
          Expanded(
            flex: 2,
            child: Gauge(label: 'GPU', value: data['gpu'], color: blue),
          ),
        ] else
          Expanded(
            flex: 4,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Row(
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  children: [
                    Flexible(
                      child: Text(
                        'CPU ${metric(data['cpu'])}',
                        style: TextStyle(
                          color: loadColor(data['cpu']),
                          fontWeight: FontWeight.w700,
                        ),
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    Flexible(
                      child: Text(
                        'GPU ${metric(data['gpu'])}',
                        style: const TextStyle(color: blue, fontSize: 10),
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                  ],
                ),
                SizedBox(
                  height: 32,
                  width: double.infinity,
                  child: CustomPaint(painter: Spark(objects(data['history']))),
                ),
              ],
            ),
          ),
        ...readings,
      ],
    );
  }
}

const caption = TextStyle(color: dim, fontSize: 10);

class Stat extends StatelessWidget {
  const Stat(this.name, this.value, this.sub, {super.key, this.detail});
  final String name;
  final dynamic value;
  final String? sub;
  final String? detail;

  @override
  Widget build(BuildContext context) => Column(
    mainAxisSize: MainAxisSize.min,
    children: [
      Text(name, style: caption),
      FittedBox(
        fit: BoxFit.scaleDown,
        child: Text(
          metric(value),
          style: TextStyle(
            fontSize: 19,
            fontWeight: FontWeight.w700,
            color: loadColor(value),
          ),
        ),
      ),
      if (sub != null)
        Text(sub!, maxLines: 2, textAlign: TextAlign.center, style: caption),
      if (detail != null)
        Text(
          detail!,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: caption,
        ),
    ],
  );
}

class Gauge extends StatelessWidget {
  const Gauge({
    super.key,
    required this.label,
    required this.value,
    required this.color,
  });
  final String label;
  final dynamic value;
  final Color color;

  @override
  Widget build(BuildContext context) => Center(
    child: ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: 82, maxHeight: 82),
      child: AspectRatio(
        aspectRatio: 1,
        child: Stack(
          alignment: Alignment.center,
          children: [
            Positioned.fill(
              child: CircularProgressIndicator(
                value: fill(value) ?? 0,
                color: color,
                backgroundColor: line,
                strokeWidth: 3,
              ),
            ),
            Padding(
              padding: const EdgeInsets.all(6),
              child: FittedBox(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      metric(value),
                      style: TextStyle(
                        color: value is num ? color : dim,
                        fontWeight: FontWeight.w700,
                        fontSize: 17,
                      ),
                    ),
                    Text(label, style: caption),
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

class Meter extends StatelessWidget {
  const Meter(
    this.label,
    this.value, {
    super.key,
    required this.color,
    this.detail,
  });
  final String label;
  final dynamic value;
  final Color color;
  final String? detail;

  @override
  Widget build(BuildContext context) => Column(
    children: [
      Row(
        children: [
          Expanded(
            child: Text(
              label.toUpperCase(),
              style: caption,
              overflow: TextOverflow.ellipsis,
            ),
          ),
          if (detail != null) Text('${detail!}  ', style: caption),
          Text(
            metric(value),
            style: TextStyle(
              color: value is num ? color : dim,
              fontWeight: FontWeight.w700,
            ),
          ),
        ],
      ),
      const SizedBox(height: 2),
      LinearProgressIndicator(
        value: fill(value) ?? 0,
        color: color,
        backgroundColor: line,
        minHeight: 5,
      ),
    ],
  );
}

class Spark extends CustomPainter {
  Spark(this.points);
  final List<Json> points;

  @override
  void paint(Canvas canvas, Size size) {
    canvas.drawLine(
      Offset(0, size.height),
      Offset(size.width, size.height),
      Paint()..color = line,
    );
    if (points.length < 2) return;
    for (final (field, color) in [('gpu', blue), ('cpu', green)]) {
      final path = Path();
      var active = false;
      for (final (index, point) in points.indexed) {
        final value = fill(point[field]);
        if (value == null) {
          active = false;
          continue;
        }
        final x = size.width * index / (points.length - 1);
        final y = size.height * (1 - value);
        if (active) {
          path.lineTo(x, y);
        } else {
          path.moveTo(x, y);
        }
        active = true;
      }
      canvas.drawPath(
        path,
        Paint()
          ..color = color
          ..style = PaintingStyle.stroke
          ..strokeWidth = 1.3,
      );
    }
  }

  @override
  bool shouldRepaint(Spark oldDelegate) => oldDelegate.points != points;
}

class AccountTile extends StatelessWidget {
  const AccountTile(this.data, this.now, {super.key});
  final Json data;
  final DateTime now;

  int rank(Json w) {
    final label = (w['label'] as String? ?? '').toLowerCase();
    if (w['main'] == true) return 0;
    if (w['kind'] == 'weekly' ||
        label.contains('weekly') ||
        label == 'seven day') {
      return 1;
    }
    if (w['kind'] == 'monthly' || label.contains('monthly')) return 2;
    return 3;
  }

  num? remaining(Json w) =>
      w['used'] is num ? 100 - (w['used'] as num).clamp(0, 100) : null;

  @override
  Widget build(BuildContext context) {
    final windows = objects(data['windows']);
    final ranked = windows.indexed.toList()
      ..sort((left, right) {
        final byRank = rank(left.$2).compareTo(rank(right.$2));
        return byRank == 0 ? left.$1.compareTo(right.$1) : byRank;
      });
    final primary = ranked.isEmpty ? null : ranked.first.$2;
    final left = primary == null ? null : remaining(primary);
    final label =
        data['label'] as String? ?? data['vendor'] as String? ?? 'Account';
    final status = data['status'] as String? ?? 'unavailable';
    return Column(
      mainAxisAlignment: MainAxisAlignment.spaceBetween,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Expanded(
              child: Text(
                label.toUpperCase(),
                style: const TextStyle(fontWeight: FontWeight.w700),
              ),
            ),
            Text((data['host'] as String? ?? '').toUpperCase(), style: caption),
            const SizedBox(width: 4),
            Badge(status),
          ],
        ),
        if (data['plan'] is String)
          Text(
            (data['plan'] as String).toUpperCase(),
            style: const TextStyle(fontSize: 10, color: green),
          ),
        Padding(
          padding: const EdgeInsets.symmetric(vertical: 8),
          child: Row(
            children: [
              SizedBox(
                width: 68,
                child: Gauge(
                  label: 'LEFT',
                  value: left,
                  color: quotaColor(left),
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      primary == null
                          ? 'No quota reading'
                          : '${metric(left)} left',
                      style: TextStyle(
                        fontSize: primary == null ? 12 : 22,
                        fontWeight: FontWeight.w700,
                        color: quotaColor(left),
                      ),
                    ),
                    if (primary != null)
                      Text('${primary['label']}', style: caption),
                    for (final (_, window) in ranked.skip(1))
                      Meter(
                        '${window['label']}',
                        remaining(window),
                        color: quotaColor(remaining(window)),
                        detail: window['resetAt'] == null
                            ? null
                            : countdown(window['resetAt'], now),
                      ),
                  ],
                ),
              ),
            ],
          ),
        ),
        if (data['message'] is String)
          Text(data['message'] as String, style: caption),
        const Divider(height: 8, color: line),
        Row(
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          children: [
            const Text('RESET IN', style: caption),
            Text(
              countdown(primary?['resetAt'], now),
              style: const TextStyle(fontWeight: FontWeight.w700),
            ),
          ],
        ),
      ],
    );
  }
}

class UsageTotals extends StatelessWidget {
  const UsageTotals(this.usage, {super.key});
  final Json usage;

  @override
  Widget build(BuildContext context) {
    final models = objects(usage['models']);
    return Padding(
      padding: const EdgeInsets.all(14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Text(
            'T3 CODE TOKEN USAGE',
            style: TextStyle(fontWeight: FontWeight.w700),
          ),
          const SizedBox(height: 6),
          Text(
            usage['sinceDay'] == null
                ? 'Usage totals unavailable'
                : '${usage['sinceDay']} – ${usage['untilDay']} · ${usage['status']}',
            style: caption,
          ),
          if (usage['accessRequired'] is num &&
              (usage['accessRequired'] as num) > 0)
            Text(
              '${usage['accessRequired']} usage access requests in T3 Code',
              style: caption,
            ),
          for (final model in models)
            ListTile(
              contentPadding: EdgeInsets.zero,
              title: Text(
                '${model['model']}',
                style: const TextStyle(fontSize: 12, color: ink),
              ),
              subtitle: Text(
                '${model['provider']} · ${model['inputTokens']} in · ${model['outputTokens']} out',
                style: caption,
              ),
              trailing: Text(
                model['records'] == model['unpricedRecords']
                    ? '—'
                    : '\$${(model['costUsd'] as num).toStringAsFixed(2)}${model['unpricedRecords'] == 0 ? '' : ' partial'}',
                style: caption,
              ),
            ),
        ],
      ),
    );
  }
}

class BoardBackground extends CustomPainter {
  const BoardBackground();
  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()
      ..color = green.withValues(alpha: .045)
      ..strokeWidth = 1;
    for (double x = 0; x < size.width; x += 40) {
      canvas.drawLine(Offset(x, 0), Offset(x, size.height), paint);
    }
    for (double y = 0; y < size.height; y += 40) {
      canvas.drawLine(Offset(0, y), Offset(size.width, y), paint);
    }
  }

  @override
  bool shouldRepaint(BoardBackground oldDelegate) => false;
}
