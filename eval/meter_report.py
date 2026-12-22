"""Reads the router's meter and says whether the router earns its place.

Usage:  python3 eval/meter_report.py /mnt/project-files/model-router/meter

Weight is an estimate. It uses the Opus 5.6 list price ratios, because Anthropic doesn't publish how
the usage limit counts: input 1, stored for 5 minutes 1.25, for 1 hour 2, written 5, reread 0.05."""
import argparse, collections, glob, json, os, sys

RATIOS = {'input': 1, 'stored5m': 1.25, 'stored1h': 2, 'reread': 0.05, 'written': 5}
LEVELS = ['helper', 'low', 'medium', 'high', 'xhigh', 'max']
MIN_STEP_UPS = 10   # fewer in two weeks: the router does too little
MIN_FIXED = 0.5     # share of step-ups after which the check has to pass
WINDOW = 2          # turns the check gets to pass, the stepped-up one included


def read(folder):
    """The lines of every thread, one list per file. Stops on a line it can't read."""
    paths = sorted(glob.glob(os.path.join(folder, '*.jsonl')))
    if not paths:
        sys.exit(f'no meter files (*.jsonl) in {folder}')
    threads = []
    for path in paths:
        turns = []
        for number, text in enumerate(open(path, 'rb'), 1):
            try:
                turn = json.loads(text)
                weight(turn), turn['helper'], turn['level'], turn['why'], turn['checks']['fixed']
            except (ValueError, KeyError, TypeError) as err:
                sys.exit(f'{path}, line {number} is broken: {err!r}')
            turns.append(turn)
        if not turns:
            sys.exit(f'{path} is empty')
        threads.append(turns)
    return threads


def weight(turn):
    tokens = turn['tokens']
    return 0 if tokens is None else sum(tokens[kind] * ratio for kind, ratio in RATIOS.items())


def by_level(threads):
    """(level, turns, average weight, share of the total) for each level used; helpers are one row."""
    weights = collections.defaultdict(list)
    for turn in (t for thread in threads for t in thread):
        weights['helper' if turn['helper'] else str(turn['level'])].append(weight(turn))
    total = sum(map(sum, weights.values())) or 1
    order = LEVELS + sorted(set(weights) - set(LEVELS))
    return [(name, len(weights[name]), sum(weights[name]) / len(weights[name]), sum(weights[name]) / total)
            for name in order if name in weights]


def step_ups(threads):
    """How often the router stepped up, and how often the check passed within WINDOW turns."""
    count = fixed = 0
    for thread in threads:
        turns = [t for t in thread if not t['helper']]
        for i, turn in enumerate(turns):
            if turn['why'] == 'stepped up' and (i == 0 or turns[i - 1]['why'] != 'stepped up'):
                count += 1
                fixed += any(t['checks']['fixed'] for t in turns[i:i + WINDOW])
    return count, fixed


def verdict(count, fixed):
    if count < MIN_STEP_UPS:
        return f'Fewer than {MIN_STEP_UPS} step-ups: the router does too little. Switch it off and use fixed levels.'
    if fixed / count >= MIN_FIXED:
        return 'Keep the router: the check passed in time after at least half of the step-ups.'
    return 'Switch it off: the check passed in time after fewer than half of the step-ups.'


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('folder', help='the meter folder')
    threads = read(ap.parse_args().folder)
    print(f"{'level':8}{'turns':>7}{'average weight':>16}{'share':>8}")
    for name, turns, average, share in by_level(threads):
        print(f'{name:8}{turns:7}{average:16,.0f}{share:8.0%}')
    count, fixed = step_ups(threads)
    tags = sum(t['why'] == 'tag' for thread in threads for t in thread)
    turns = sum(not t['helper'] for thread in threads for t in thread)
    print(f'\nStepped up {count} times; the check then passed within {WINDOW} turns {fixed} times.')
    print(f'Tags typed: {tags} in {turns} turns. If that is often, the levels are wrong: change them first.')
    print(verdict(count, fixed))


if __name__ == '__main__':
    main()
