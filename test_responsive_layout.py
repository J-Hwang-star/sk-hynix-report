import functools
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from sk_hynix_report import analyze, render_html, signal
from test_detect_trend import _make_path, _synth_df

ROOT = Path(__file__).resolve().parent
PROBE = ROOT / 'responsive_probe.cjs'


@functools.lru_cache(maxsize=None)
def report_html():
    df = _synth_df(_make_path([(200, 0.001)]))
    analysis = analyze(df)
    return render_html([], analysis, signal(analysis, []), 3)


@functools.lru_cache(maxsize=None)
def measure_layout(width=320):
    with tempfile.TemporaryDirectory(prefix='sk_hynix_responsive_') as tmp:
        path = Path(tmp) / 'report.html'
        path.write_text(report_html(), encoding='utf-8')
        result = subprocess.run(
            ['node', str(PROBE), str(path), str(width)],
            capture_output=True, text=True, encoding='utf-8', timeout=60,
            cwd=ROOT,
        )
        if result.returncode or not result.stdout.strip():
            raise AssertionError(f'Chrome probe failed: {result.stderr[-1000:]}')
        return json.loads(result.stdout)


class ResponsiveLayoutTest(unittest.TestCase):
    def test_canvas_stays_inside_mobile_card_content(self):
        layout = measure_layout(320)
        self.assertLessEqual(layout['canvasOverflow'], 0, layout)

    def test_mobile_sentiment_bar_uses_readable_full_width(self):
        layout = measure_layout(320)
        self.assertGreaterEqual(layout['sentimentBarWidth'], 200, layout)

    def test_mobile_chart_labels_and_legend_are_not_clipped(self):
        layout = measure_layout(320)
        self.assertEqual(layout['clippedLabels'], [], layout)

    def test_mobile_refresh_hint_does_not_cover_title(self):
        layout = measure_layout(320)
        self.assertFalse(layout['hintOverlapsHeader'], layout)


if __name__ == '__main__':
    unittest.main()
