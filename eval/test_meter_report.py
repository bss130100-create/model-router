"""Offline tests for meter_report.py, on made-up lines."""
import json, os, sys, tempfile, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import meter_report as mr


def line(why='rated', level='medium', helper=None, fixed=0, tokens=(0, 0, 0, 0, 100)):
    keys = ('input', 'stored5m', 'stored1h', 'reread', 'written')
    return {'helper': helper, 'level': level, 'why': why, 'tokens': dict(zip(keys, tokens)) if tokens else None,
            'checks': {'passed': 0, 'failed': 0, 'fixed': fixed}}


class ReportTest(unittest.TestCase):
    def test_weight_uses_the_price_ratios(self):
        self.assertEqual(mr.weight(line(tokens=(1, 100, 100, 100, 100))), 1 + 125 + 200 + 5 + 500)
        self.assertEqual(mr.weight(line(tokens=None)), 0)

    def test_levels_are_counted_apart_from_helpers(self):
        rows = mr.by_level([[line(), line(), line(level='high', tokens=(0, 0, 0, 0, 400)), line(level='low', helper='a1')]])
        self.assertEqual(rows, [('helper', 1, 500, 500 / 3500), ('medium', 2, 500, 1000 / 3500), ('high', 1, 2000, 2000 / 3500)])

    def test_a_step_up_is_one_run_of_turns_and_has_two_turns_to_pass(self):
        up = 'stepped up'
        self.assertEqual(mr.step_ups([[line(), line(up), line(up, fixed=1), line()]]), (1, 1))
        self.assertEqual(mr.step_ups([[line(up, fixed=1)], [line(up), line(), line(fixed=1)]]), (2, 1))
        self.assertEqual(mr.step_ups([[line(up), line(up), line(up, fixed=1)]]), (1, 0))

    def test_a_helper_between_two_turns_does_not_split_a_step_up(self):
        self.assertEqual(mr.step_ups([[line('stepped up'), line(None, helper='a1'), line('stepped up', fixed=1)]]), (1, 1))

    def test_verdict_follows_the_pass_marks(self):
        self.assertIn('too little', mr.verdict(9, 9))
        self.assertIn('Keep', mr.verdict(10, 5))
        self.assertIn('Switch it off', mr.verdict(10, 4))

    def test_read_takes_only_the_thread_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            open(os.path.join(tmp, 'README.md'), 'w').write('not a line')
            open(os.path.join(tmp, 'a.jsonl'), 'w').write(json.dumps(line()) + '\n')
            self.assertEqual(mr.read(tmp), [[line()]])

    def test_a_broken_line_or_an_empty_folder_stops_with_a_clear_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaisesRegex(SystemExit, 'no meter files'):
                mr.read(tmp)
            for bad in ('{"level": "med', '{"level": "medium"}', '7'):
                open(os.path.join(tmp, 'a.jsonl'), 'w').write(json.dumps(line()) + '\n' + bad + '\n')
                with self.assertRaisesRegex(SystemExit, r'a\.jsonl, line 2'):
                    mr.read(tmp)

    def test_an_empty_file_or_damaged_bytes_stop_it_too(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, 'a.jsonl')
            open(path, 'w').close()
            with self.assertRaisesRegex(SystemExit, r'a\.jsonl is empty'):
                mr.read(tmp)
            open(path, 'wb').write(json.dumps(line()).encode() + b'\n{"why": "\xff\xfe"}\n')
            with self.assertRaisesRegex(SystemExit, r'a\.jsonl, line 2'):
                mr.read(tmp)


if __name__ == '__main__':
    unittest.main()
