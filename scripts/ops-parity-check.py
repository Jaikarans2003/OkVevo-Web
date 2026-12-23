#!/usr/bin/env python3
"""Read-only staging vs production parity check. Never prints secret values.

  python3 scripts/ops-parity-check.py              # exit 1 on any difference or problem
  python3 scripts/ops-parity-check.py --self-test

Compares Cloud Scheduler timers, Cloud Run jobs, Secret Manager names, and
live model / price row counts (one READ ONLY transaction per project, needs
node_modules) between okvevo-testing and text2video-16cbf, and flags timers
whose last run failed or whose Bearer header no longer matches CRON_SECRET.
Run it before and after every production release.
"""
import json
import os
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlparse

STAGING, PRODUCTION, REGION = 'okvevo-testing', 'text2video-16cbf', 'us-central1'
ROOT = Path(__file__).resolve().parent.parent

COUNTS_SQL = """
select json_build_object(
  'models_live', (select count(*) from media_models where status = 'active'),
  'models_live_fal', (select count(distinct m.id) from media_models m join media_model_routes r on r.model_id = m.id
                       where m.status = 'active' and r.vendor = 'fal' and r.available),
  'models_live_higgsfield', (select count(distinct m.id) from media_models m join media_model_routes r on r.model_id = m.id
                              where m.status = 'active' and r.vendor = 'higgsfield' and r.available),
  'price_rows', (select coalesce(json_object_agg(k, n), '{}') from (
                   select vendor || '/' || source k, count(*) n from media_vendor_cost_overrides
                    where valid_to is null group by 1) x),
  'sale_rows', (select count(*) from media_vendor_cost_history where valid_to is null and honour_vendor_sale_end)
) c
"""
# Session-level SETs leak across the Supavisor transaction pooler; scope read-only to this transaction.
COUNTS_NODE = (
    "const s=require('postgres')(process.env.DATABASE_URL,{max:1,prepare:false,connect_timeout:10});"
    "s.begin('read only',t=>t.unsafe(process.argv[1])).then(r=>{console.log(JSON.stringify(r[0].c));return s.end()})"
    ".catch(e=>{console.error(e.message);process.exit(1)})"
)


def gcloud(*args):
    out = subprocess.run(['gcloud', *args, '--format=json'], check=True, capture_output=True, text=True, stdin=subprocess.DEVNULL)
    return json.loads(out.stdout or '[]')


def secret_value(project, name):
    out = subprocess.run(['gcloud', 'secrets', 'versions', 'access', 'latest', f'--secret={name}', f'--project={project}'],
                         capture_output=True, text=True, stdin=subprocess.DEVNULL)
    return out.stdout if out.returncode == 0 else None


def db_counts(project):
    out = subprocess.run(['node', '-e', COUNTS_NODE, COUNTS_SQL], cwd=ROOT, capture_output=True, text=True, timeout=60,
                         stdin=subprocess.DEVNULL, env={**os.environ, 'DATABASE_URL': secret_value(project, 'DATABASE_URL') or ''})
    if out.returncode != 0:
        return {'error': 'count query failed'}
    c = json.loads(out.stdout)
    rows = c.pop('price_rows')
    return {**c, **{f'price_rows {k}': v for k, v in rows.items()}}


def timer_row(job, secret, project=''):
    http = job.get('httpTarget', {})
    auth = http.get('headers', {}).get('Authorization', '')
    if 'oauthToken' in http:
        kind = 'oauth+STRAY-bearer' if auth else 'oauth'
    elif auth.lower().startswith('bearer '):
        kind = 'bearer' if auth.split(None, 1)[1] == secret else 'bearer-STALE'
    else:
        kind = 'none'
    uri = urlparse(http.get('uri', ''))
    return {
        'schedule': job.get('schedule'),
        'state': job.get('state'),
        'target': uri.path.replace(f'/namespaces/{project}/', '/namespaces/PROJECT/'),
        'auth': kind,
        'deadline': job.get('attemptDeadline'),
        'retry': json.dumps(job.get('retryConfig', {}), sort_keys=True),
        'last': 'ok' if not job.get('status', {}).get('code') else f"code {job['status']['code']}",
        'lastAt': (job.get('lastAttemptTime') or '')[:19],
    }


def run_job_row(job):
    spec = job['spec']['template']['spec']['template']['spec']
    env = spec['containers'][0].get('env', [])
    secrets = sorted(e['name'] for e in env if 'valueFrom' in e)
    last = job.get('status', {}).get('latestCreatedExecution', {})
    return {'secrets': ','.join(secrets), 'last': last.get('completionStatus', 'none')}


def snapshot(project):
    secret = secret_value(project, 'CRON_SECRET')
    timers = {j['name'].rsplit('/', 1)[-1]: timer_row(j, secret, project)
              for j in gcloud('scheduler', 'jobs', 'list', f'--project={project}', f'--location={REGION}')}
    jobs = {j['metadata']['name']: run_job_row(j) for j in gcloud('run', 'jobs', 'list', f'--project={project}', f'--region={REGION}')}
    names = {s['name'].rsplit('/', 1)[-1] for s in gcloud('secrets', 'list', f'--project={project}')}
    return {'timers': timers, 'jobs': jobs, 'secrets': names, 'db': db_counts(project)}


# Fields that are per-run state, not config: reported as problems, not differences.
STATE_FIELDS = {'last', 'lastAt'}


def compare(stg, prod):
    diffs, problems = [], []
    for kind in ('timers', 'jobs'):
        for name in sorted(stg[kind].keys() | prod[kind].keys()):
            a, b = stg[kind].get(name), prod[kind].get(name)
            if a is None or b is None:
                diffs.append(f"{kind[:-1]} {name}: only in {'production' if a is None else 'staging'}")
                continue
            for field in sorted(a.keys() - STATE_FIELDS):
                if a[field] != b[field]:
                    diffs.append(f"{kind[:-1]} {name}.{field}: staging={a[field]} production={b[field]}")
    for name in sorted(stg['secrets'] ^ prod['secrets']):
        diffs.append(f"secret {name}: only in {'staging' if name in stg['secrets'] else 'production'}")
    for key in sorted(stg['db'].keys() | prod['db'].keys()):
        a, b = stg['db'].get(key, 0), prod['db'].get(key, 0)
        if a != b:
            diffs.append(f"db {key}: staging={a} production={b}")
    for env, snap in (('staging', stg), ('production', prod)):
        if 'error' in snap['db']:
            problems.append(f"{env} db: {snap['db']['error']}")
        for name, row in snap['timers'].items():
            if row['auth'] == 'bearer-STALE':
                problems.append(f"{env} timer {name}: Authorization does not match CRON_SECRET")
            if row['auth'] == 'oauth+STRAY-bearer':
                problems.append(f"{env} timer {name}: OAuth timer also sends a Bearer header")
            if row['state'] == 'ENABLED' and row['last'] != 'ok':
                problems.append(f"{env} timer {name}: last run {row['last']} at {row['lastAt']}")
        for name, row in snap['jobs'].items():
            if row['last'] not in ('EXECUTION_SUCCEEDED', 'none'):
                problems.append(f"{env} run job {name}: last execution {row['last']}")
    return diffs, problems


def self_test():
    timer = {'schedule': '* * * * *', 'state': 'ENABLED', 'target': '/api/cron/x', 'auth': 'bearer',
             'deadline': '180s', 'retry': '{}', 'last': 'ok', 'lastAt': ''}
    stg = {'timers': {'a': timer, 'b': timer}, 'jobs': {}, 'secrets': {'S', 'T'},
           'db': {'models_live': 181, 'price_rows fal/manual': 195, 'sale_rows': 45}}
    prod = {'timers': {'a': {**timer, 'schedule': '*/5 * * * *', 'last': 'code 4', 'lastAt': 'x'}},
            'jobs': {'j': {'secrets': 'S', 'last': 'EXECUTION_FAILED'}}, 'secrets': {'S'},
            'db': {'models_live': 44, 'sale_rows': 45}}
    diffs, problems = compare(stg, prod)
    assert 'db models_live: staging=181 production=44' in diffs, diffs
    assert 'db price_rows fal/manual: staging=195 production=0' in diffs, diffs
    assert not any('sale_rows' in d for d in diffs), diffs
    assert 'timer a.schedule: staging=* * * * * production=*/5 * * * *' in diffs, diffs
    assert 'timer b: only in staging' in diffs and 'job j: only in production' in diffs, diffs
    assert 'secret T: only in staging' in diffs, diffs
    assert not any('.last' in d for d in diffs), 'run state is not a config difference'
    assert problems == ['production timer a: last run code 4 at x', 'production run job j: last execution EXECUTION_FAILED'], problems
    stale = timer_row({'httpTarget': {'headers': {'Authorization': 'Bearer old'}}}, 'new')
    assert stale['auth'] == 'bearer-STALE'
    stray = timer_row({'httpTarget': {'headers': {'Authorization': 'Bearer s'}, 'oauthToken': {}}}, 's')
    assert stray['auth'] == 'oauth+STRAY-bearer'
    run = timer_row({'httpTarget': {'uri': 'https://x/apis/run.googleapis.com/v1/namespaces/p1/jobs/j:run', 'oauthToken': {}}}, None, 'p1')
    assert run['target'] == '/apis/run.googleapis.com/v1/namespaces/PROJECT/jobs/j:run', run
    print('self-test ok')


def table(snap, env):
    print(f"\n{env}: timers")
    for name, r in sorted(snap['timers'].items()):
        print(f"  {name:32} {r['schedule']:14} {r['state']:8} {r['auth']:12} last {r['last']:8} {r['lastAt']}  {r['target']}")
    print(f"{env}: run jobs")
    for name, r in sorted(snap['jobs'].items()):
        print(f"  {name:32} secrets={r['secrets']} last={r['last']}")
    print(f"{env}: catalog and prices")
    for key, n in sorted(snap['db'].items()):
        print(f"  {key:32} {n}")


def main():
    if '--self-test' in sys.argv:
        return self_test()
    stg, prod = snapshot(STAGING), snapshot(PRODUCTION)
    table(stg, 'staging')
    table(prod, 'production')
    diffs, problems = compare(stg, prod)
    print('\nDifferences:' if diffs else '\nDifferences: none')
    for d in diffs:
        print('  ' + d)
    print('Problems:' if problems else 'Problems: none')
    for p in problems:
        print('  ' + p)
    sys.exit(1 if diffs or problems else 0)


if __name__ == '__main__':
    main()
