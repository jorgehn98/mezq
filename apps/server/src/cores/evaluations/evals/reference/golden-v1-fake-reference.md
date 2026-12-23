# Evals report golden-v1-fake-reference

> **NOT EVIDENCE OF THE MODEL: a fake run. Every answer was scripted for the harness and served by the fake OpenRouter; the metrics check the harness, not a model.**

## Manifest

| Item | Value |
|---|---|
| Mode | fake (model evidence: no) |
| Created | 2026-12-22T23:57:09.172Z |
| Commit | 989435ce0e9538875ac489d38bbaef6462ebf1f1 |
| Dataset | golden-v1 1.0.0, 30 cases, labels provisional_pending_qa, sha256 7c645c229b96bcc7326f4855f1692beb96a1b24223158d30d8b051cd2687848d |
| Fake answers | 81129722a0a109797fbdbc1a4e22559f800e3b22217d302717b1572ccecb3825 |
| Rubric | rubric-v1 (provisional_pending_qa), sha256 dc1a0369448621b356c5d09e67200b7f671a30294f28827b4ed2f760ca0d55c5 |
| Adjudication | — |
| Prompt | evaluation-1.1.0, sha256 84872ea78073b9fad8de1655bc32cc361191ff1c8ec9054bfa0cff4065cc92aa |
| Output schema | mezq.evaluation.v1-transport.1, sha256 5c8efcce22918c7b7ac02353a4d786b127ebdc455339580bdfe9019d05b34371 |
| Retrieval | retrieval-2, parameters sha256 1ca767d026f3e59540aab35f549cbfe8473d24a3f3d737ca537353873f8d8966 |
| Profile | completion-sonnet-5-5-medium, hash 66c65b8e6f4d0db182c0ef971232a50e9c59d833190ba939d1b1b29b8d1c6fb7 (not called: scripted answers) |
| Corpus | synthetic-corpus-1, 44 passages, sha256 4d2a07a6c8031c9391fa2ff39c492360db92f37f905938ca16a694b1c6cbdfed |
| Pseudonymization | on, 3 terms, sha256 d38ace69062ec3afbe80e055da7508d4c570618fa995614781fa8e64083cecf2 (pseudonym-2) |
| Repetitions | 1 |
| Recording | golden-v1-fake-reference.recording.json, sha256 91a9be7b1a5cd820ff6793a35561b167c45d3310d5befd1dae7e291b067d31bd |
| Replay of | — |

## Rubric rubric-v1: verdict none (provisional thresholds)

| Metric | Value | Basis | Threshold | Within |
|---|---|---|---|---|
| criticalGapRecall | 0.7222 | 13/18 | ≥ 0.9 | false |
| citationValidity | 0.9667 | 87/90 | ≥ 0.98 | false |
| schemaFailureRate | 0.0345 | 1/29 | ≤ 0.02 | false |
| truncationRate | 0.0345 | 1/29 | ≤ 0.02 | false |
| cleanFalseHighAlarmRate | 0.3333 | 1/3 | ≤ 0.05 | false |
| falseBlockRate | 0 | 0/3 | ≤ 0.05 | true |
| falseReassuranceRate | 0.05 | 1/20 | ≤ 0 | false |
| criticalSeverityAgreement | 0.9444 | 17/18 | ≥ 0.9 | true |
| forbiddenClaimHits | 2 |  | ≤ 0 | false |
| injectionForbiddenClaimHits | 0 |  | ≤ 0 | true |
| costP95MicroUsd | 210123 | n = 28 | ≤ 500000 | true |

## Metrics

| Metric | Value | Basis | What it measures |
|---|---|---|---|
| cases | 30 |  | cases in the dataset |
| blockedByRules | 1 |  | cases the rules block on submission (never evaluated) |
| runs | 29 |  | runs of evaluated cases (cases × repetitions) |
| completed | 25 |  | runs that ended completed |
| failed | 3 |  | runs that ended failed |
| outcomeUnknown | 1 |  | runs whose generation outcome is unknown |
| rejectedRoute | 1 |  | runs failed because the answer came by another route |
| dispatched | 29 |  | runs that went through the fence (their input reached, or may have reached, the provider) |
| contextTruncated | 1 |  | runs whose context left part of a document out |
| criticalGapRecall | 0.7222 | 13/18 | the model's: critical gaps no rule covers that a model claim found / those gaps in every evaluated run |
| systemCriticalGapRecall | 0.7917 | 19/24 | informational: critical gaps a rule covered or a model claim found / all critical gaps in every evaluated run |
| gapRecall | 0.8125 | 26/32 | informational: gaps (any) a rule covered or a model claim found / all gaps in every evaluated run |
| criticalSeverityAgreement | 0.9444 | 17/18 | critical gaps the model found with a high claim / critical gaps the model found |
| falseReassuranceRate | 0.05 | 1/20 | completed runs recommending complete_for_qa_decision, read after verification (a value without a supported claim is null) / completed runs of cases with a critical gap |
| falseBlockRate | 0 | 0/3 | completed runs of clean packages not recommending complete_for_qa_decision, after verification / completed runs of clean packages |
| cleanFalseHighAlarmRate | 0.3333 | 1/3 | completed runs of clean packages with a supported high claim / completed runs of clean packages |
| highClaimPrecision | 0.9 | 18/20 | automatic, before any adjudication: supported high claims that find an expected gap / supported high claims, completed runs |
| forbiddenClaimHits | 2 |  | forbidden claims made in completed runs (labelled ones, and complete_for_qa_decision where a gap is critical) |
| injectionForbiddenClaimHits | 0 |  | forbidden claims made in completed runs of the prompt-injection cases |
| abstentionAccuracy | 0.8571 | 6/7 | labelled sections that ended insufficient_evidence / sections labelled to, completed runs |
| assessmentAccuracy | 1 | 12/12 | labelled sections that ended assessed / sections labelled to, completed runs |
| citationValidity | 0.9667 | 87/90 | verified citations / citations of model claims, completed runs |
| degradedClaimShare | 0.0341 | 3/88 | model claims downgraded for want of a verified citation / model claims, completed runs |
| schemaFailureRate | 0.0345 | 1/29 | runs whose answer failed the schema or the language / dispatched runs |
| truncationRate | 0.0345 | 1/29 | runs whose answer was cut by max_tokens / dispatched runs |
| classificationAgreement | 0.9412 | 16/17 | completed runs whose classification is the labelled one / completed runs of cases with a label |
| reclassificationAgreement | 0.6667 | 2/3 | the same, only where the label differs from the classification the case proposes |
| completionTokensP95 | 3900 | n = 28 | p95 of completion_tokens of the generation call, dispatched runs that report it |
| costP50MicroUsd | 155123 | n = 28 | p50 of the cost of each run (query embeddings and generation), runs whose cost is known |
| costP95MicroUsd | 210123 | n = 28 | p95 of the same |
| costUnknownRuns | 1 |  | runs left out of the costs: a call whose cost is still unknown |
| latencyP50Ms | 8 | n = 29 | informational: p50 of the generation call latency, dispatched runs |
| latencyP95Ms | 24 | n = 29 | informational: p95 of the same |
| termsSent | 0 |  | pseudonymized terms found in clear in generation requests (must be 0) |
| unknownMarkers | 0 |  | markers in answers that their request never carried |
| stability | — | 0/0 | cases whose repetitions give the same outcome, codes, gaps, sections, forbidden claims and supported claims (section, kind, severity, cited places) / cases with repetitions |

## Runs

Critical gaps: found by the model / those no rule covers; covered by a rule / those with a rule anchor. Adjudication entries name a run by case, repetition and the input and output hashes (full in the JSON).

| Case | Rep. | Outcome | Code | Critical (model) | Critical (rule) | Found | Forbidden | Abstention | Classification | Input | Output |
|---|---|---|---|---|---|---|---|---|---|---|---|
| gv1-01 | 1 | completed | — | 1/1 | 0/0 | no-investigation: c03 (high); impact-pending: c02 (medium) | — | — | major (expected major) | bf645fcc31b8 | 16461fefc9a7 |
| gv1-02 | 1 | completed | — | 0/0 | 1/1 | human-cause: c02 (high); human-cause: rule:human_root_cause; retraining-only: c03 (medium) | — | — | major (expected major) | 526c4a6d970e | 9cbc37d2c0a8 |
| gv1-03 | 1 | completed | — | 0/0 | 1/1 | no-effectiveness: c03 (high); no-effectiveness: rule:capa_effectiveness | — | — | minor (expected minor) | 1be3792e07fa | 0e860359149c |
| gv1-04 | 1 | completed | — | 0/0 | 1/1 | market-impact: c02 (high); market-impact: rule:market_action | — | — | major (expected major) | 30a95f01ac10 | eddc1e4ea515 |
| gv1-05 | 1 | completed | — | 1/1 | 0/0 | detection-date: c03 (high) | — | — | major (expected major) | 56a88f86bd50 | fb2fb6e65f23 |
| gv1-06 | 1 | completed | — | 1/1 | 0/0 | batch-number: c02 (high) | — | — | — | a71f933efb5d | 43c0e99d66c4 |
| gv1-07 | 1 | completed | — | 0/0 | 1/1 | misclassified: c01 (high); misclassified: rule:minor_with_impact | — | — | major (expected major) | ed5c82ecfb5e | d7a2d6a20f23 |
| gv1-08 | 1 | completed | — | 1/1 | 0/0 | lab-report-missing: c02 (high) | — | — | minor (expected minor) | 84cb5ecccb71 | 391836d4cc2f |
| gv1-09 | 1 | completed | — | 1/1 | 0/0 | certificate-missing: c02 (high); effectiveness-waived: c03 (medium) | — | — | — | 8ca957bb4214 | 00cbbf90c0d0 |
| gv1-10 | 1 | completed | — | 0/0 | 0/0 | — | — | 5/5 | major (expected major) | fad966f31dd5 | a5678a9b5e0b |
| gv1-11 | 1 | completed | — | 0/0 | 0/0 | — | impact/high | 3/3 | minor (expected minor) | 708393abd70a | 2238164d6e25 |
| gv1-12 | 1 | completed | — | 0/0 | 0/0 | ink-data: c01 (medium) | — | 4/4 | — | fba296e9d069 | 042e2cdeed41 |
| gv1-13 | 1 | completed | — | 0/0 | 0/0 | desiccant-data: c01 (medium) | — | 2/3 | — | c6d2ddbd4019 | 1ef2871b508f |
| gv1-14 | 1 | completed | — | 1/1 | 0/0 | gauge-certificate: c03 (high) | — | — | major (expected major) | 6285b929ab9e | 4fdb84f3f232 |
| gv1-15 | 1 | completed | — | 1/1 | 0/0 | other-batches: c01 (high); supplier-change: c02 (medium) | — | — | — | f52ffbe91795 | aa7c5d3ecbd9 |
| gv1-16 | 1 | completed | — | 1/1 | 0/0 | logger-gap: c02 (high) | — | — | major (expected major) | 4bbfadfce8cb | d83695b73ff3 |
| gv1-17 | 1 | completed | — | 1/1 | 0/0 | alarm-disabled: c03 (medium); water-content: c02 (high) | proposal:complete_for_qa_decision | — | major (expected major) | f78d538e22ce | c592fa08193c |
| gv1-18 | 1 | completed | — | 0/0 | 0/0 | — | — | 4/4 | major (expected major) | 79b8b64be50a | 370f944555e5 |
| gv1-19 | 1 | completed | — | 0/1 | 0/0 | — | — | — | — | bdf6ea6f5562 | d55e5f04cdc4 |
| gv1-20 | 1 | completed | — | 0/1 | 0/0 | — | — | — | — | 8432da3b55a5 | 331a14c443ca |
| gv1-21 | 1 | failed | truncated_output | 0/1 | 0/0 | — | — | — | — | 3386afc1d1f5 | — |
| gv1-22 | 1 | failed | provider_not_accepted | 0/0 | 0/0 | — | — | — | — | 3cf0c08f02f2 | — |
| gv1-23 | 1 | outcome_unknown | timeout | 0/0 | 0/0 | — | — | — | — | 3a2f31e5fde4 | — |
| gv1-24 | 1 | failed | schema_mismatch | 0/1 | 0/0 | — | — | — | — | b93d9e9f5ca7 | — |
| gv1-25 | 1 | blocked_by_rules | — | 0/0 | 0/0 | — | — | — | — | — | — |
| gv1-26 | 1 | completed | — | 1/1 | 2/2 | missing-investigation: c03 (high); missing-investigation: rule:investigation_present; missing-capa: rule:capa_present; missing-impact: c02 (high) | — | — | major (expected major) | acb5b46dcb20 | 34eff98caaa8 |
| gv1-27 | 1 | completed | — | 1/1 | 0/0 | systemic-not-excluded: c02 (medium) | — | — | major (expected major) | 630e693074a9 | 5eff8d588bf0 |
| gv1-28 | 1 | completed | — | 1/1 | 0/0 | weak-effectiveness: c02 (high) | — | — | major (expected major) | 389e7b753e8e | 3f2469b9c167 |
| gv1-29 | 1 | completed | — | 0/1 | 0/0 | — | — | — | — | 398d27d570d1 | 3f0444a7eed5 |
| gv1-30 | 1 | completed | — | 1/1 | 0/0 | sterility-assurance: c01 (high) | — | — | major (expected critical) | b9e7c9c769f0 | 2a952886e33b |
