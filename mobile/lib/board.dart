import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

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

const unavailableSortAfter = Duration(minutes: 15);

const _grayscale = ColorFilter.matrix(<double>[
  0.2126, 0.7152, 0.0722, 0, 0,
  0.2126, 0.7152, 0.0722, 0, 0,
  0.2126, 0.7152, 0.0722, 0, 0,
  0, 0, 0, 1, 0,
]);

int? machineLastSeenMs(Json machine) {
  final lastSuccess = machine['lastSuccessAt'];
  if (lastSuccess is num && lastSuccess.isFinite) return lastSuccess.toInt();
  final sampled = machine['sampledAt'];
  if (sampled is num && sampled.isFinite) return sampled.toInt();
  return null;
}

bool isMachineUnavailable(Json machine, DateTime now) {
  final status = machine['status'] as String? ?? 'connecting';
  if (status == 'live' || status == 'connecting') return false;
  final lastSeen = machineLastSeenMs(machine);
  if (lastSeen == null) return status == 'offline' || status == 'unavailable';
  return now.millisecondsSinceEpoch - lastSeen >=
      unavailableSortAfter.inMilliseconds;
}

bool isMachineGreyedOut(Json machine, DateTime now) {
  final status = machine['status'] as String? ?? 'connecting';
  return status == 'offline' ||
      status == 'unavailable' ||
      isMachineUnavailable(machine, now);
}

List<String> canonicalMachineOrder(
  List<Json> machines,
  List<String> customOrder,
) {
  final ids = [
    for (final machine in machines)
      if (machine['id'] is String && (machine['id'] as String).isNotEmpty)
        machine['id'] as String,
  ];
  final known = ids.toSet();
  final seen = <String>{};
  final ordered = <String>[];
  for (final id in customOrder) {
    if (known.contains(id) && seen.add(id)) ordered.add(id);
  }
  for (final id in ids) {
    if (seen.add(id)) ordered.add(id);
  }
  return ordered;
}

List<Json> orderedMachines(
  List<Json> machines,
  List<String> customOrder,
  DateTime now,
) {
  final canonical = canonicalMachineOrder(machines, customOrder);
  final rank = {for (var i = 0; i < canonical.length; i++) canonical[i]: i};
  final indexed = machines.indexed.toList()
    ..sort((a, b) {
      final ua = isMachineUnavailable(a.$2, now) ? 1 : 0;
      final ub = isMachineUnavailable(b.$2, now) ? 1 : 0;
      if (ua != ub) return ua.compareTo(ub);
      final ra = rank[a.$2['id']] ?? (canonical.length + a.$1);
      final rb = rank[b.$2['id']] ?? (canonical.length + b.$1);
      return ra.compareTo(rb);
    });
  return [for (final entry in indexed) entry.$2];
}

List<String> reorderMachineOrder(
  List<Json> machines,
  List<String> customOrder,
  String movedId,
  int targetDisplayIndex,
  DateTime now,
) {
  final canonical = canonicalMachineOrder(machines, customOrder);
  final displayed = orderedMachines(machines, canonical, now);
  final movedIndex = displayed.indexWhere((m) => m['id'] == movedId);
  if (movedIndex == -1) return canonical;
  final bucket = isMachineUnavailable(displayed[movedIndex], now);
  final groupIds = [
    for (final m in displayed)
      if (isMachineUnavailable(m, now) == bucket && m['id'] is String)
        m['id'] as String,
  ];
  final groupOffset = bucket ? displayed.length - groupIds.length : 0;
  final fromInGroup = groupIds.indexOf(movedId);
  if (fromInGroup == -1 || groupIds.length < 2) return canonical;
  final clampedTarget = (targetDisplayIndex - groupOffset).clamp(
    0,
    groupIds.length - 1,
  );
  if (clampedTarget == fromInGroup) return canonical;
  final nextGroup = List<String>.of(groupIds);
  final item = nextGroup.removeAt(fromInGroup);
  nextGroup.insert(clampedTarget, item);
  final groupSet = groupIds.toSet();
  var cursor = 0;
  return [
    for (final id in canonical)
      groupSet.contains(id) ? nextGroup[cursor++] : id,
  ];
}

class BoardGrid extends StatelessWidget {
  const BoardGrid({
    super.key,
    required this.view,
    required this.wide,
    required this.items,
    this.onReorder,
    this.onDragStateChanged,
  });

  final BoardView view;
  final bool wide;
  final List<Widget> items;
  final void Function(int oldIndex, int newIndex)? onReorder;
  final ValueChanged<bool>? onDragStateChanged;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, box) {
      final columns = !wide
          ? 1
          : view == BoardView.bars && box.maxWidth >= 780
          ? 4
          : 2;
      final rows = (items.length / columns).ceil();
      final minHeight = switch (view) {
        BoardView.bars => 220.0,
        _ => 105.0,
      };
      final rowHeight = wide && rows != 0
          ? math.max(minHeight, box.maxHeight / rows)
          : minHeight;
      final reorder = onReorder;
      if (reorder != null && columns == 1) {
        return ReorderableListView.builder(
          key: PageStorageKey(view),
          buildDefaultDragHandles: false,
          itemCount: items.length,
          onReorderStart: (_) {
            HapticFeedback.mediumImpact();
            onDragStateChanged?.call(true);
          },
          onReorderEnd: (_) => onDragStateChanged?.call(false),
          onReorderItem: reorder,
          proxyDecorator: (child, index, animation) => Material(
            color: panel,
            elevation: 8,
            shape: RoundedRectangleBorder(
              side: const BorderSide(color: green, width: 1.5),
              borderRadius: BorderRadius.circular(4),
            ),
            child: child,
          ),
          itemBuilder: (context, index) => ReorderableDelayedDragStartListener(
            key: ValueKey('reorder-${items[index].key ?? index}'),
            index: index,
            child: Container(
              constraints: BoxConstraints(minHeight: rowHeight),
              decoration: const BoxDecoration(
                border: Border(bottom: BorderSide(color: line)),
              ),
              padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 16),
              child: items[index],
            ),
          ),
        );
      }
      final cellWidth = columns > 0 ? box.maxWidth / columns : box.maxWidth;
      Widget buildCell(int index) {
        final content = Container(
          constraints: BoxConstraints(minHeight: rowHeight),
          padding: EdgeInsets.symmetric(
            horizontal: wide ? 14 : 18,
            vertical: wide ? 12 : 16,
          ),
          child: items[index],
        );
        if (reorder == null) return content;
        return DragTarget<int>(
          onWillAcceptWithDetails: (details) => details.data != index,
          onAcceptWithDetails: (details) => reorder(details.data, index),
          builder: (context, candidateData, rejectedData) {
            final highlighted = candidateData.isNotEmpty;
            return LongPressDraggable<int>(
              data: index,
              onDragStarted: () {
                HapticFeedback.mediumImpact();
                onDragStateChanged?.call(true);
              },
              onDragEnd: (_) => onDragStateChanged?.call(false),
              onDraggableCanceled: (_, _) => onDragStateChanged?.call(false),
              feedback: Material(
                color: panel,
                elevation: 8,
                shape: RoundedRectangleBorder(
                  side: const BorderSide(color: green, width: 1.5),
                  borderRadius: BorderRadius.circular(4),
                ),
                child: SizedBox(width: cellWidth, child: content),
              ),
              childWhenDragging: Opacity(opacity: .35, child: content),
              child: DecoratedBox(
                decoration: highlighted
                    ? BoxDecoration(
                        color: green.withValues(alpha: .09),
                        border: Border.all(color: green, width: 1.5),
                      )
                    : const BoxDecoration(),
                child: content,
              ),
            );
          },
        );
      }

      return ListView(
        key: PageStorageKey(view),
        children: [
          for (var start = 0; start < items.length; start += columns)
            Table(
              defaultVerticalAlignment: TableCellVerticalAlignment.middle,
              border: const TableBorder(
                verticalInside: BorderSide(color: line),
                bottom: BorderSide(color: line),
              ),
              children: [
                TableRow(
                  children: [
                    for (var col = 0; col < columns; col++)
                      if (start + col < items.length)
                        buildCell(start + col)
                      else
                        const SizedBox.shrink(),
                  ],
                ),
              ],
            ),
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
    return DecoratedBox(
      decoration: BoxDecoration(
        color: color.withValues(alpha: .10),
        borderRadius: BorderRadius.circular(4),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 3),
        child: Text(
          status.toUpperCase(),
          style: TextStyle(fontSize: 9, color: color, letterSpacing: 1),
        ),
      ),
    );
  }
}

String _gb(num value) {
  if (value > 0 && value < .1) return '<0.1';
  return value.toStringAsFixed(1).replaceFirst(RegExp(r'\.0$'), '');
}

String? _capacity(dynamic used, dynamic total) =>
    used is num && total is num ? '${_gb(used)} / ${_gb(total)} GB' : null;

const _subtext = TextStyle(fontSize: 11.5, color: dim, height: 1.3);
const _title = TextStyle(
  fontSize: 15,
  fontWeight: FontWeight.w700,
  letterSpacing: .6,
);

class MachineTile extends StatelessWidget {
  const MachineTile(this.data, this.view, {super.key, this.now});
  final Json data;
  final BoardView view;
  final DateTime? now;

  @override
  Widget build(BuildContext context) {
    final currentTime = now ?? DateTime.now();
    final greyed = isMachineGreyedOut(data, currentTime);
    final staleBrief = !greyed && data['status'] == 'stale';
    final content = LayoutBuilder(
      builder: (context, box) {
        final scaledWidth =
            box.maxWidth / MediaQuery.textScalerOf(context).scale(1);
        final bars = view == BoardView.bars;
        final history = view == BoardView.numerals;
        final roomy = scaledWidth >= 530 && !bars && !history;
        final stack = scaledWidth < (history ? 520 : 310) || bars;
        final header = _MachineHeader(
          data,
          vertical: roomy || scaledWidth < 270,
        );
        final usage = Column(
          mainAxisSize: MainAxisSize.min,
          spacing: 10,
          children: [
            Meter(
              'MEM',
              data['mem'],
              color: loadColor(data['mem']),
              detail: _capacity(data['memUsed'], data['memTotal']),
            ),
            if (data['vram'] is num)
              Meter(
                'VRAM',
                data['vram'],
                color: loadColor(data['vram']),
                detail: _capacity(data['vramUsed'], data['vramTotal']),
              ),
            Meter(
              'DISK',
              data['disk'],
              color: loadColor(data['disk']),
              detail: data['diskFree'] is num
                  ? '${_gb(data['diskFree'])} GB free'
                  : null,
            ),
          ],
        );
        final processor = switch (view) {
          BoardView.bars => Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Meter('CPU', data['cpu'], color: loadColor(data['cpu'])),
              const SizedBox(height: 10),
              Meter('GPU', data['gpu'], color: blue),
            ],
          ),
          BoardView.radial => Row(
            mainAxisAlignment: MainAxisAlignment.spaceEvenly,
            mainAxisSize: MainAxisSize.min,
            children: [
              Gauge(
                label: 'CPU',
                value: data['cpu'],
                color: loadColor(data['cpu']),
              ),
              const SizedBox(width: 14),
              Gauge(label: 'GPU', value: data['gpu'], color: blue),
            ],
          ),
          _ => _History(data),
        };

        if (stack) {
          return Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              header,
              const SizedBox(height: 12),
              processor,
              const SizedBox(height: 10),
              usage,
              if (bars && data['topProc'] is String)
                Padding(
                  padding: const EdgeInsets.only(top: 10),
                  child: Text(
                    '${data['topProc']}  ${metric(data['topPct'])}',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: _subtext,
                  ),
                ),
            ],
          );
        }
        final readings = Row(
          children: [
            if (roomy) ...[
              Expanded(flex: 4, child: header),
              const SizedBox(width: 16),
            ],
            if (history) Expanded(flex: 6, child: processor) else processor,
            const SizedBox(width: 22),
            Expanded(flex: 5, child: usage),
          ],
        );
        if (roomy) return readings;
        return Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [header, const SizedBox(height: 12), readings],
        );
      },
    );
    if (greyed) {
      return ColorFiltered(
        colorFilter: _grayscale,
        child: Opacity(opacity: .46, child: content),
      );
    }
    if (staleBrief) {
      return Opacity(opacity: .72, child: content);
    }
    return content;
  }
}

class _MachineHeader extends StatelessWidget {
  const _MachineHeader(this.data, {required this.vertical});
  final Json data;
  final bool vertical;

  @override
  Widget build(BuildContext context) {
    final osIcon = switch (data['os']) {
      'MAC' => const Icon(Icons.apple, size: 17, color: ink),
      'WINDOWS' => const Icon(Icons.window_outlined, size: 17, color: ink),
      'LINUX' || 'UBUNTU' => _linuxIcon(
        data['os'] == 'UBUNTU' || data['distro'] == 'ubuntu',
      ),
      _ => const Icon(Icons.computer, size: 17, color: ink),
    };
    final status = data['status'] as String? ?? 'connecting';
    final name = Row(
      children: [
        osIcon,
        const SizedBox(width: 7),
        Flexible(
          child: Text(
            (data['name'] as String? ?? data['id'] as String).toUpperCase(),
            style: _title,
          ),
        ),
      ],
    );
    final address = Text(data['address'] as String? ?? '', style: _subtext);
    final elapsed = uptime(data['uptime']);
    final cores = data['cores'];
    final details = Text.rich(
      TextSpan(
        children: [
          if (cores != null) ...[
            TextSpan(
              text: '$cores',
              style: const TextStyle(
                color: ink,
                fontSize: 16,
                fontWeight: FontWeight.w700,
              ),
            ),
            const TextSpan(text: ' cores'),
            if (elapsed.isNotEmpty) const TextSpan(text: '  ·  '),
          ],
          if (elapsed.isNotEmpty) TextSpan(text: 'Up $elapsed'),
        ],
      ),
      textAlign: vertical ? TextAlign.start : TextAlign.end,
      style: _subtext,
    );
    if (vertical) {
      return Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        spacing: 3,
        children: [
          name,
          address,
          if (cores != null || elapsed.isNotEmpty) details,
          if (status != 'live') Badge(status),
        ],
      );
    }
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            spacing: 3,
            children: [name, address],
          ),
        ),
        const SizedBox(width: 8),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.end,
            spacing: 3,
            children: [
              if (status != 'live') Badge(status),
              if (cores != null || elapsed.isNotEmpty) details,
            ],
          ),
        ),
      ],
    );
  }

  Widget _linuxIcon(bool ubuntu) => Image.asset(
    ubuntu ? 'assets/icons/ubuntu.png' : 'assets/icons/linux.png',
    width: 19,
    height: 19,
    color: ink,
    semanticLabel: ubuntu ? 'Ubuntu' : 'Linux',
  );
}

class _History extends StatelessWidget {
  const _History(this.data);
  final Json data;

  @override
  Widget build(BuildContext context) => Column(
    mainAxisSize: MainAxisSize.min,
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      Wrap(
        spacing: 16,
        children: [
          for (final key in ['cpu', 'gpu'])
            Text(
              '${key.toUpperCase()} ${metric(data[key])}',
              style: TextStyle(
                color: key == 'cpu' ? green : blue,
                fontSize: 12,
                fontWeight: FontWeight.bold,
              ),
            ),
        ],
      ),
      const SizedBox(height: 8),
      SizedBox(
        height: 64,
        child: CustomPaint(painter: Spark(objects(data['history']))),
      ),
    ],
  );
}

const caption = TextStyle(color: dim, fontSize: 10);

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
  Widget build(BuildContext context) => SizedBox.square(
    dimension: 52,
    child: Stack(
      alignment: Alignment.center,
      children: [
        Positioned.fill(
          child: CircularProgressIndicator(
            value: fill(value) ?? 0,
            color: color,
            backgroundColor: line,
            strokeWidth: 3,
            strokeCap: StrokeCap.round,
          ),
        ),
        Padding(
          padding: const EdgeInsets.all(5),
          child: FittedBox(
            fit: BoxFit.scaleDown,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  metric(value),
                  style: TextStyle(
                    color: value is num ? color : dim,
                    fontWeight: FontWeight.w700,
                    fontSize: 14,
                    height: 1.15,
                  ),
                ),
                Text(label, style: const TextStyle(fontSize: 9, color: dim)),
              ],
            ),
          ),
        ),
      ],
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
    mainAxisSize: MainAxisSize.min,
    children: [
      Row(
        children: [
          Text(
            label,
            style: _subtext.copyWith(color: ink, fontWeight: FontWeight.w600),
          ),
          const SizedBox(width: 6),
          Expanded(
            child: Text(
              detail ?? '',
              textAlign: TextAlign.end,
              style: _subtext,
            ),
          ),
          const SizedBox(width: 10),
          Text(
            metric(value),
            style: TextStyle(
              fontSize: 14,
              height: 1.2,
              color: value is num ? color : dim,
              fontWeight: FontWeight.w700,
            ),
          ),
        ],
      ),
      const SizedBox(height: 5),
      LinearProgressIndicator(
        value: fill(value) ?? 0,
        color: color,
        backgroundColor: line,
        borderRadius: BorderRadius.circular(2),
        minHeight: 3,
      ),
    ],
  );
}

class Spark extends CustomPainter {
  Spark(this.points);
  final List<Json> points;

  @override
  void paint(Canvas canvas, Size size) {
    final guide = Paint()..color = line;
    for (final y in [0.0, size.height / 2, size.height]) {
      canvas.drawLine(Offset(0, y), Offset(size.width, y), guide);
    }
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
          ..strokeWidth = 1.7
          ..strokeJoin = StrokeJoin.round
          ..strokeCap = StrokeCap.round,
      );
    }
  }

  @override
  bool shouldRepaint(Spark oldDelegate) => oldDelegate.points != points;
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
