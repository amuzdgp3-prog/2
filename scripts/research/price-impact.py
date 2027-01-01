#!/usr/bin/env python3
"""Read-only pricing comparisons over frozen services, toys and tariff histories.

No database/network access. Outputs contain private business data and stay out of Git.
Restocking expense is not consumed-prize COGS; adjusted comparisons are observational.
"""
import argparse
from collections import defaultdict
from datetime import datetime, timedelta
from decimal import Decimal, ROUND_HALF_UP
import hashlib
import importlib.util
import json
from pathlib import Path


def sibling(name):
    spec=importlib.util.spec_from_file_location(name.replace('-','_'),Path(__file__).with_name(name+'.py'))
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
    return module


H=sibling('price-frequency-report')
P=sibling('vendista_pulse_audit')
D=lambda value:Decimal(str(value))
METRICS=('games','revenue','toys','toy_units','bank','model')


def enrich(data,evidence):
    histories={h['terminal']:h for h in evidence['terminals']}
    terminals={t['id']:P.vendista_id(t['serial']) for t in data['terminals']
               if t['serial'].startswith('50') and t['serial'][2:].isdigit()}
    payments=defaultdict(list);identities=set();bindings=defaultdict(list);loads=defaultdict(list)
    for payment in data['payments']:
        identity=(payment['provider'],payment['provider_transaction_id'])
        if identity in identities:raise ValueError('Duplicate payment identity')
        identities.add(identity)
        if payment['match_status']=='MATCHED':payments[payment['matched_machine_number']].append(payment)
    for b in data['terminal_bindings']:bindings[b['terminal_id']].append(b)
    for toy in data['toy_distributions']:loads[toy['service_id']].append(toy)
    previous={};previous_counters={};initial={p['id']:p['initial_game_counter']for p in data['placements']}
    for service in sorted(data['services'],key=lambda s:(s['placement_id'],H.moment(s['occurred_at']),s['id'])):
        previous_counters[service['id']]=previous.get(service['placement_id'],initial[service['placement_id']])
        previous[service['placement_id']]=service['game_counter']
    result=[]
    for r in H.build_intervals(data):
        if r['machine_number'].startswith('QA-'):continue
        flags=[];chosen=[p for p in payments[r['machine_number']]if r['start']<=H.moment(p['occurred_at'])<r['end']]
        bank=sum((D(p['amount']) for p in chosen),D(0));credits=D(0);rates=set();low=high=D(0)
        for payment in chosen:
            at=H.moment(payment['occurred_at']);amount=D(payment['amount']);tid=payment['terminal_id']
            history=histories.get(terminals.get(tid))
            if not history or payment['payment_type']!='CASHLESS' or amount<0:
                flags.append('unknown_tariff_or_payment');continue
            nominal,possible=P.payment_rates(at,history)
            relevant=[b for b in bindings[tid]if H.moment(b['started_at'])<=at and (not b['ended_at'] or at<H.moment(b['ended_at']))]
            if len(relevant)!=1 or relevant[0]['machine_number']!=r['machine_number'] or payment['matched_placement_id']!=r['placement_id']:
                flags.append('binding_or_placement')
            if nominal is None or None in possible:
                flags.append('unknown_tariff');continue
            credits+=amount/nominal;rates.add(float(nominal))
            deltas=[D(r['price'])*amount/value-amount for value in possible]
            low+=min(deltas);high+=max(deltas)
        if bank!=D(r['cashless_amount']):flags.append('bank_mismatch')
        games=D(r['new_games']);revenue=D(r['revenue'])
        divisor=D(r['counter_divisor_applied']or 1)
        computed=((D(r['game_counter'])-D(previous_counters[r['id']]))/divisor-D(r['test_games'])).quantize(D('.0001'),rounding=ROUND_HALF_UP)
        if computed!=games:flags.append('counter_arithmetic_mismatch')
        if abs(games*D(r['price'])-revenue)>D('.011'):flags.append('revenue_mismatch')
        toy_cost=sum((D(t['quantity'])*D(t['unit_cost_snapshot'])for t in loads[r['id']]),D(0))
        if abs(toy_cost-D(r['toy_cost']))>D('.011'):flags.append('toy_cost_mismatch')
        if credits>games:flags.append('paid_credits_above_counter_games')
        r.update(games=float(games),toys=float(toy_cost),toy_units=sum(t['quantity']for t in loads[r['id']]),
                 bank=float(bank),model=float(revenue-D(r['price'])*credits+bank),
                 model_low=float(revenue-high),model_high=float(revenue-low),
                 rates=sorted(rates),flags=sorted(set(flags)))
        result.append(r)
    return result,histories,terminals


def allocate(rows,segments,*,strict=False,price=None,unchanged_bank=False):
    total=dict(days=0.,**{k:0. for k in METRICS});flags=set();ids=[]
    for r in rows:
        overlap=sum(max(0.,(min(end,r['end'])-max(start,r['start'])).total_seconds()/H.DAY)for start,end in segments)
        if not overlap:continue
        if strict and (not H.stable_regular(r) or (price is not None and r['price']!=price)):
            flags.add('unstable_or_first_interval')
        if unchanged_bank and any(value!=10 for value in r['rates']):flags.add('bank_price_not_10')
        flags.update(r['flags']);fraction=overlap/r['days'];total['days']+=overlap;ids.append(r['id'])
        for k in METRICS:total[k]+=float(r[k])*fraction
    expected=sum((end-start).total_seconds()/H.DAY for start,end in segments)
    if abs(total['days']-expected)>1e-8:flags.add('incomplete_coverage')
    total.update(net=total['model']-total['toys'],nominal_net=total['revenue']-total['toys'],
                 flags=sorted(flags),service_ids=ids,expected_days=expected)
    for k in (*METRICS,'net','nominal_net'):total[k+'_day']=total[k]/total['days']if total['days'] else None
    total['toy_per_game']=total['toys']/total['games']if total['games'] else None
    total['toy_unit_cost']=total['toys']/total['toy_units']if total['toy_units'] else None
    return total


def continuous(placements,start,end):
    return any(H.moment(p['started_at'])<=start and (not p['ended_at'] or H.moment(p['ended_at'])>=end)for p in placements)


def controls(by,placements,machines,target,before,after):
    start=min(s for s,e in before);end=max(e for s,e in after);result=[]
    for m,rows in by.items():
        if m==target or machines[m]['machine_type']!=machines[target]['machine_type']:continue
        if not continuous(placements[m],start,end):continue
        # A control cannot change its cash or bank tariff between either window.
        active=[r for r in rows if r['end']>start and r['start']<end]
        if any(r['price']!=10 or r['previous_price']!=10 or any(v!=10 for v in r['rates'])for r in active):continue
        b=allocate(rows,before,strict=True,price=10,unchanged_bank=True);a=allocate(rows,after,strict=True,price=10,unchanged_bank=True)
        if b['flags']or a['flags']:continue
        result.append(dict(machine=m,before=b,after=a))
    return result


def relative_comparison(before,after,reference):
    result={}
    for k in ('games','revenue','model','toys','toy_units','net'):
        b,a=before[k+'_day'],after[k+'_day']
        cb=sum(r['before'][k+'_day']for r in reference)/len(reference)if reference else None
        ca=sum(r['after'][k+'_day']for r in reference)/len(reference)if reference else None
        factor=ca/cb if cb and cb>0 and ca is not None else None
        counterfactual=b*factor if factor is not None and b is not None else None
        result[k]=dict(before=b,after=a,change=H.percentage(a,b),control_before=cb,control_after=ca,
                       control_change=H.percentage(ca,cb),counterfactual=counterfactual,
                       relative_change=H.percentage(a,counterfactual),
                       extra_day=a-counterfactual if counterfactual is not None and a is not None else None)
    return result


def site_events(data,by,placements,machines,start,end,horizon=28):
    events=[]
    for m,rows in by.items():
        transitions=[r for r in rows if r['price']==20 and r['previous_price']==10 and r['end']>=start and r['start']<end]
        if not transitions:continue
        event=transitions[-1];left,right=event['start'],event['end'];pid=event['placement_id']
        eligible=[r for r in rows if r['placement_id']==pid and H.stable_regular(r)]
        previous_change=max((r['end']for r in rows if r['placement_id']==pid and r['end']<=left and r['price']!=10),default=start)
        next_change=min((r['start']for r in rows if r['placement_id']==pid and r['start']>=right and r['price']!=20),default=end)
        before=[r for r in eligible if r['price']==10 and r['start']>=max(start,left-timedelta(days=horizon),previous_change)and r['end']<=left]
        after=[r for r in eligible if r['price']==20 and r['start']>=right and r['end']<=min(end,right+timedelta(days=horizon),next_change)]
        if not before or not after:
            events.append(dict(machine=m,type=machines[m]['machine_type'],placement_id=pid,start=left,end=right,enough=False,reason='no_closed_comparison',earlier=len(transitions)-1));continue
        before_segments=[(r['start'],r['end'])for r in before];after_segments=[(r['start'],r['end'])for r in after]
        b=allocate(before,before_segments);a=allocate(after,after_segments)
        reference=controls(by,placements,machines,m,before_segments,after_segments)
        enough=len(before)>=2 and len(after)>=2 and min(b['days'],a['days'])>=7
        events.append(dict(machine=m,type=machines[m]['machine_type'],placement_id=pid,start=left,end=right,
                           before_segments=before_segments,after_segments=after_segments,before=b,after=a,
                           enough=enough,valid=not b['flags']and not a['flags'],controls=reference,
                           controlled=enough and not b['flags']and not a['flags']and len(reference)>=1,
                           adequate_controls=len(reference)>=5,
                           comparison=relative_comparison(b,a,reference),earlier=len(transitions)-1))
    return events


def bank_events(data,by,placements,machines,histories,terminals,start,end):
    result=[];bindings=data['terminal_bindings'];payments=defaultdict(list)
    for payment in data['payments']:payments[payment['matched_machine_number']].append(payment)
    for tid,device in terminals.items():
        history=histories.get(device)
        if not history:continue
        rates=P.rate_events(history)
        for (prior,old),(changed,new)in zip(rates,rates[1:]):
            if old!=10 or new!=20 or not start<=changed<end:continue
            active=[b for b in bindings if b['terminal_id']==tid and H.moment(b['started_at'])<=changed and (not b['ended_at']or changed<H.moment(b['ended_at']))]
            if len(active)!=1:continue
            binding=active[0];m=binding['machine_number']
            if m not in machines or not any(H.moment(p['started_at'])<start for p in placements[m]):continue
            # Whole seven-day samples, after the 24h+minute uncertainty period.
            post=changed.astimezone(H.TZ).replace(hour=0,minute=0,second=0,microsecond=0)+timedelta(days=2)
            days=min(7,(end-post).days)
            if days<1:continue
            prior_end=changed.astimezone(H.TZ).replace(hour=0,minute=0,second=0,microsecond=0)
            before=[(prior_end-timedelta(days=days),prior_end)];after=[(post,post+timedelta(days=days))]
            if H.moment(binding['started_at'])>before[0][0]or(binding['ended_at']and H.moment(binding['ended_at'])<after[0][1]):continue
            if not continuous(placements[m],before[0][0],after[0][1]):continue
            def bank(machine,segments,terminal=None):
                chosen=[p for p in payments[machine]if p['match_status']=='MATCHED'and p['payment_type']=='CASHLESS'
                        and(terminal is None or p['terminal_id']==terminal)and any(a<=H.moment(p['occurred_at'])<b for a,b in segments)]
                return dict(amount=sum(float(p['amount'])for p in chosen),transactions=len(chosen))
            b,a=bank(m,before,tid),bank(m,after,tid);reference=[]
            for cm,rr in by.items():
                if cm==m or machines[cm]['machine_type']!=machines[m]['machine_type']:continue
                if not continuous(placements[cm],before[0][0],after[0][1]):continue
                overlapping=[r for r in rr if r['end']>before[0][0]and r['start']<after[0][1]]
                if not overlapping or any(r['price']!=10 or r['previous_price']!=10 or any(v!=10 for v in r['rates'])for r in overlapping):continue
                bound=[q for q in bindings if q['machine_number']==cm and H.moment(q['started_at'])<=before[0][0]and(not q['ended_at']or H.moment(q['ended_at'])>=after[0][1])]
                if len(bound)!=1:continue
                h=histories.get(terminals.get(bound[0]['terminal_id']))
                if not h:continue
                checkpoints=[before[0][0],after[0][1]-timedelta(microseconds=1)]
                checkpoints += [t for t,v in P.rate_events(h)if before[0][0]<t<after[0][1]]
                if any(P.payment_rates(t,h)[0]!=10 for t in checkpoints):continue
                reference.append(dict(machine=cm,before=bank(cm,before),after=bank(cm,after)))
            cb=sum(x['before']['amount']for x in reference);ca=sum(x['after']['amount']for x in reference)
            ref_factor=ca/cb if cb else None;cf=b['amount']*ref_factor if ref_factor is not None else None
            result.append(dict(machine=m,type=machines[m]['machine_type'],device=device,changed=changed,days=days,
                               before_segments=before,after_segments=after,before=b,after=a,controls=reference,
                               mature=days==7,controlled=days==7 and len(reference)>=1 and cf is not None and cf>0,
                               adequate_controls=len(reference)>=5,zero_base=b['amount']==0,
                               change=H.percentage(a['amount'],b['amount']),control_change=H.percentage(ca,cb),
                               relative_change=H.percentage(a['amount'],cf),counterfactual=cf,
                               paid_credits_before=b['amount']/10,paid_credits_after=a['amount']/20))
    return result


def sum_phases(events):
    result=dict(machines=[r['machine']for r in events],n=len(events))
    for k in ('games','model','revenue','toys','toy_units','net'):
        b=sum(r['before'][k+'_day']for r in events);a=sum(r['after'][k+'_day']for r in events)
        cf=sum(r['comparison'][k]['counterfactual']for r in events)if events and all(r['comparison'][k]['counterfactual']is not None for r in events)else None
        result[k]=dict(before=b,after=a,change=H.percentage(a,b),counterfactual=cf,
                       relative_change=H.percentage(a,cf),extra_day=a-cf if cf is not None else None)
    result['net_positive']=sum(r['comparison']['net']['extra_day']is not None and r['comparison']['net']['extra_day']>0 for r in events)
    return result


def analyse(data,evidence,start,end):
    rows,histories,terminals=enrich(data,evidence);by=defaultdict(list);placements=defaultdict(list)
    machines={m['machine_number']:m for m in data['machines']}
    for r in rows:by[r['machine_number']].append(r)
    for p in data['placements']:placements[p['machine_number']].append(p)
    site=site_events(data,by,placements,machines,start,end)
    bank=bank_events(data,by,placements,machines,histories,terminals,start,end)
    converted={r['machine']for r in site}|{r['machine']for r in bank}
    # Also retain changes with no following service (otherwise their effect is unknowable).
    for a in data['audit_changes']:
        old,new=a.get('old_values',{}),a.get('new_values',{})
        if a['entity']in('machine','machines')and float(old.get('price_per_game')or 0)==10 and float(new.get('price_per_game')or 0)==20 and start<=H.moment(a['occurred_at'])<end:
            converted.add(str(a['entity_id']))
    monthly={};cohorts={};quality={};same_type_quality={}
    for days in (21,25):
        windows=[(datetime(2026,m,1,tzinfo=H.TZ),datetime(2026,m,1,tzinfo=H.TZ)+timedelta(days=days))for m in(9,10,11,12)]
        complete=[m for m in by if any(H.moment(p['started_at'])<start for p in placements[m])and all('incomplete_coverage'not in allocate(by[m],[w])['flags']for w in windows)]
        treated=sorted(set(complete)&converted,key=H.machine_key)
        control=[m for m in complete if m not in converted and all(r['price']==10 and all(v==10 for v in r['rates'])for r in by[m]if start<r['end']and r['start']<end)]
        cohorts[str(days)]=dict(treated=treated,control=sorted(control,key=H.machine_key))
        monthly[str(days)]={}
        for label,group in [('treated',treated),('control',control)]:
            monthly[str(days)][label]=[]
            for a,b in windows:
                items=[allocate(by[m],[(a,b)])for m in group]
                totals={k:sum(item[k]for item in items)for k in(*METRICS,'net')}
                exposure=sum(item['days']for item in items)
                monthly[str(days)][label].append(dict(month=a.strftime('%Y-%m'),machines=len(group),days=exposure,
                  **totals,**{k+'_day':v/exposure if exposure else None for k,v in totals.items()},
                  flagged_machines=[m for m,item in zip(group,items)if item['flags']]))
        quality[str(days)]={}
        for label,group in [('treated',treated),('control',control)]:
            valid=[m for m in group if all(not allocate(by[m],[w])['flags']for w in windows)]
            series=[]
            for w in windows:
                items=[allocate(by[m],[w])for m in valid];exposure=sum(item['days']for item in items)
                series.append(dict(month=w[0].strftime('%Y-%m'),machines=len(valid),
                  **{k+'_day':sum(item[k]for item in items)/exposure if exposure else None for k in(*METRICS,'net')}))
            quality[str(days)][label]=dict(machines=valid,series=series)
        same_type_quality[str(days)]={}
        common_types={machines[m]['machine_type']for m in quality[str(days)]['treated']['machines']}&{machines[m]['machine_type']for m in quality[str(days)]['control']['machines']}
        for kind in sorted(common_types):
            same_type_quality[str(days)][kind]={}
            for label in ('treated','control'):
                valid=[m for m in quality[str(days)][label]['machines']if machines[m]['machine_type']==kind]
                series=[]
                for w in windows:
                    items=[allocate(by[m],[w])for m in valid];exposure=sum(item['days']for item in items)
                    series.append(dict(month=w[0].strftime('%Y-%m'),machines=len(valid),
                      **{k+'_day':sum(item[k]for item in items)/exposure if exposure else None for k in(*METRICS,'net')}))
                same_type_quality[str(days)][kind][label]=dict(machines=valid,series=series)
    controlled=[r for r in site if r.get('controlled')]
    paired=[r for r in site if r.get('enough')and r.get('valid')]
    short=[r for r in site_events(data,by,placements,machines,start,end,horizon=14)if r.get('controlled')]
    common={r['machine']for r in short}&{r['machine']for r in controlled}
    return dict(snapshot=data['snapshot_reference'],start=start,end=end,site=site,bank=bank,
                converted=sorted(converted,key=H.machine_key),cohorts=cohorts,monthly=monthly,quality_monthly=quality,same_type_quality=same_type_quality,
                paired_summary=sum_phases(paired),controlled_summary=sum_phases(controlled),
                sensitivity14=sum_phases(short),common14_28=dict(machines=sorted(common,key=H.machine_key),
                  days14=sum_phases([r for r in short if r['machine']in common]),
                  days28=sum_phases([r for r in controlled if r['machine']in common])),
                leave_one_out=[dict(omitted=r['machine'],summary=sum_phases([e for e in controlled if e['machine']!=r['machine']]))for r in controlled],
                addresses={m:(sorted(placements[m],key=lambda p:H.moment(p['started_at']))[-1].get('address')if placements[m]else None)for m in machines},
                flags=dict(__import__('collections').Counter(f for r in rows if r['end']>=start for f in r['flags'])))


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('dataset',type=Path);parser.add_argument('evidence',type=Path);parser.add_argument('output',type=Path)
    parser.add_argument('--start',default='2026-09-01');parser.add_argument('--end',default='2027-01-01')
    args=parser.parse_args();raw=args.dataset.read_bytes();data=json.loads(raw);evidence=json.loads(args.evidence.read_text())
    if args.start!='2026-09-01' or args.end!='2027-01-01':
        raise ValueError('The monthly panel is explicitly September–December 2026')
    if H.moment(args.end+'T00:00:00+03:00')>H.moment(data['snapshot_reference']).replace(hour=0,minute=0,second=0,microsecond=0):
        raise ValueError('The requested end exceeds the last complete source day')
    result=analyse(data,evidence,H.moment(args.start+'T00:00:00+03:00'),H.moment(args.end+'T00:00:00+03:00'))
    result['dataset_sha256']=hashlib.sha256(raw).hexdigest();result['evidence_sha256']=hashlib.sha256(args.evidence.read_bytes()).hexdigest()
    args.output.mkdir(parents=True,exist_ok=True)
    (args.output/'results.json').write_text(json.dumps(result,ensure_ascii=False,indent=2,default=lambda v:v.isoformat()))
    print(json.dumps({k:result[k]for k in('converted','paired_summary','controlled_summary','sensitivity14')},ensure_ascii=False))


if __name__=='__main__':main()
