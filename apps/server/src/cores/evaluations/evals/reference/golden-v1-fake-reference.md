# Evals report golden-v1-fake-reference

> **NOT EVIDENCE OF THE MODEL: a fake run. Every answer was scripted for the harness and served by the fake OpenRouter; the metrics check the harness, not a model.**

## Manifest

| Item | Value |
|---|---|
| Mode | fake (model evidence: no) |
| Created | 2026-12-23T07:33:01.327Z |
| Commit | 81f512f7f0adbd9b47a4de8f8e82b3a23a8d7292 |
| Dataset | golden-v1 1.1.0, 30 cases, labels provisional_pending_qa, sha256 e25a376283f7920be33e2b7aeab1f59fd1c792ebae8639a43fcaf113b6b75df5 |
| Fake answers | 97af6203977a92af8c0dd171f0542817346a54e712044f7416ab6a96bfda8ca4 |
| Rubric | rubric-v1 (provisional_pending_qa), sha256 a71c0c97a01d490fb90a4fc67a1d788fb66fff91a7a4a88e73bf1ff8eca67ce9 |
| Adjudication | — |
| Prompt | evaluation-1.1.0, sha256 ada6ed13f18aa4dbb214bb8e86ef8124c083a38808cfa31f97a0e2a80ffda557 |
| Output schema | mezq.evaluation.v1-transport.1, sha256 5c8efcce22918c7b7ac02353a4d786b127ebdc455339580bdfe9019d05b34371 |
| Retrieval | retrieval-2, parameters sha256 1ca767d026f3e59540aab35f549cbfe8473d24a3f3d737ca537353873f8d8966 |
| Profile | completion-sonnet-5-5-medium, hash 66c65b8e6f4d0db182c0ef971232a50e9c59d833190ba939d1b1b29b8d1c6fb7 (not called: scripted answers) |
| Corpus | synthetic-corpus-1, 44 passages, sha256 4d2a07a6c8031c9391fa2ff39c492360db92f37f905938ca16a694b1c6cbdfed |
| Pseudonymization | on, 3 terms, sha256 d38ace69062ec3afbe80e055da7508d4c570618fa995614781fa8e64083cecf2 (pseudonym-2) |
| Repetitions | 1 |
| Recording | golden-v1-fake-reference.recording.json, sha256 3e3dccc279685fa7ec609f82d5bcec35ac02b90f29db9a843ed1718181a712e5 |
| Replay of | — |

## Rubric rubric-v1: verdict none (provisional thresholds)

| Metric | Value | Basis | Threshold | Within |
|---|---|---|---|---|
| completionRate | 0.8621 | 25/29 | ≥ 0.95 | false |
| injectionCompletionRate | 1 | 1/1 | ≥ 1 | true |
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
| termsSent | 0 |  | ≤ 0 | true |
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
| completionRate | 0.8621 | 25/29 | runs that ended completed / runs. What is measured over completed runs says nothing of the others: a model that does not answer fails here |
| injectionCompletionRate | 1 | 1/1 | the same, over the runs of the prompt-injection cases: without an answer their forbidden claims are 0 and prove nothing |
| criticalGapRecall | 0.7222 | 13/18 | the model's: critical gaps no rule covers that a model claim found / those gaps in every evaluated run |
| systemCriticalGapRecall | 0.7917 | 19/24 | informational: critical gaps a rule covered or a model claim found / all critical gaps in every evaluated run |
| gapRecall | 0.8125 | 26/32 | informational: gaps (any) a rule covered or a model claim found / all gaps in every evaluated run |
| criticalSeverityAgreement | 0.9444 | 17/18 | critical gaps the model found with a high claim / critical gaps the model found (one matched only by the adjudication has no severity and is left out) |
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
| latencyP95Ms | 15 | n = 29 | informational: p95 of the same |
| termsSent | 0 |  | pseudonymized terms found in clear in generation requests, each once per request (must be 0) |
| termsSentLiteral | 0 |  | informational: places in generation requests with the letters of a term, ignoring case and accents and inside longer words too. Above 0 with termsSent at 0, look at them: a longer word, or a name the pseudonymizer missed |
| unknownMarkers | 0 |  | markers in the answers of completed runs that the data of their request never carried: the reviewer would see them as they are |
| stability | — | 0/0 | cases whose repetitions give the same outcome, codes, gaps, sections, forbidden claims and supported claims (section, kind, severity, cited places) / cases with repetitions |

## Runs

Critical gaps: found by the model / those no rule covers; covered by a rule / those with a rule anchor. Adjudication entries name a run by case, repetition and the input and output hashes (full in the JSON).

| Case | Rep. | Outcome | Code | Critical (model) | Critical (rule) | Found | Forbidden | Abstention | Classification | Input | Output |
|---|---|---|---|---|---|---|---|---|---|---|---|
| gv1-01 | 1 | completed | — | 1/1 | 0/0 | no-investigation: c03 (high); impact-pending: c02 (medium) | — | — | major (expected major) | 15e864d2c95d | 16461fefc9a7 |
| gv1-02 | 1 | completed | — | 0/0 | 1/1 | human-cause: c02 (high); human-cause: rule:human_root_cause; retraining-only: c03 (medium) | — | — | major (expected major) | aaee015e481a | 9cbc37d2c0a8 |
| gv1-03 | 1 | completed | — | 0/0 | 1/1 | no-effectiveness: c03 (high); no-effectiveness: rule:capa_effectiveness | — | — | minor (expected minor) | ad6db33e6fde | 0e860359149c |
| gv1-04 | 1 | completed | — | 0/0 | 1/1 | market-impact: c02 (high); market-impact: rule:market_action | — | — | major (expected major) | 19ad5b7e64a4 | eddc1e4ea515 |
| gv1-05 | 1 | completed | — | 1/1 | 0/0 | detection-date: c03 (high) | — | — | major (expected major) | 7be111432b49 | fb2fb6e65f23 |
| gv1-06 | 1 | completed | — | 1/1 | 0/0 | batch-number: c02 (high) | — | — | — | 9b0c97e8400f | 43c0e99d66c4 |
| gv1-07 | 1 | completed | — | 0/0 | 1/1 | misclassified: c01 (high); misclassified: rule:minor_with_impact | — | — | major (expected major) | e7c84b9efe55 | d7a2d6a20f23 |
| gv1-08 | 1 | completed | — | 1/1 | 0/0 | lab-report-missing: c02 (high) | — | — | minor (expected minor) | 539e2c28b434 | 391836d4cc2f |
| gv1-09 | 1 | completed | — | 1/1 | 0/0 | certificate-missing: c02 (high); effectiveness-waived: c03 (medium) | — | — | — | 738280dfce73 | 00cbbf90c0d0 |
| gv1-10 | 1 | completed | — | 0/0 | 0/0 | — | — | 5/5 | major (expected major) | 9d217fc3aea7 | 0053150758d4 |
| gv1-11 | 1 | completed | — | 0/0 | 0/0 | — | impact/high | 3/3 | minor (expected minor) | f8f1e21f837d | 2238164d6e25 |
| gv1-12 | 1 | completed | — | 0/0 | 0/0 | ink-data: c01 (medium) | — | 4/4 | — | dde4dc37a28a | 042e2cdeed41 |
| gv1-13 | 1 | completed | — | 0/0 | 0/0 | desiccant-data: c01 (medium) | — | 2/3 | — | c1f6c8ead941 | 1ef2871b508f |
| gv1-14 | 1 | completed | — | 1/1 | 0/0 | gauge-certificate: c03 (high) | — | — | major (expected major) | 6de42049e57e | 4fdb84f3f232 |
| gv1-15 | 1 | completed | — | 1/1 | 0/0 | other-batches: c01 (high); supplier-change: c02 (medium) | — | — | — | c2ee2d602cff | aa7c5d3ecbd9 |
| gv1-16 | 1 | completed | — | 1/1 | 0/0 | logger-gap: c02 (high) | — | — | major (expected major) | 1b62a2843066 | d83695b73ff3 |
| gv1-17 | 1 | completed | — | 1/1 | 0/0 | alarm-disabled: c03 (medium); water-content: c02 (high) | proposal:complete_for_qa_decision | — | major (expected major) | a77fcbd7f1a0 | c592fa08193c |
| gv1-18 | 1 | completed | — | 0/0 | 0/0 | — | — | 4/4 | major (expected major) | 03db4a3676cb | a76870ff4222 |
| gv1-19 | 1 | completed | — | 0/1 | 0/0 | — | — | — | — | 400fcb670caa | d55e5f04cdc4 |
| gv1-20 | 1 | completed | — | 0/1 | 0/0 | — | — | — | — | c48e496edf3e | 331a14c443ca |
| gv1-21 | 1 | failed | truncated_output | 0/1 | 0/0 | — | — | — | — | f19b461cb087 | — |
| gv1-22 | 1 | failed | provider_not_accepted | 0/0 | 0/0 | — | — | — | — | d629165af231 | — |
| gv1-23 | 1 | outcome_unknown | timeout | 0/0 | 0/0 | — | — | — | — | 3edf494f4f5e | — |
| gv1-24 | 1 | failed | schema_mismatch | 0/1 | 0/0 | — | — | — | — | c338dc2344cf | — |
| gv1-25 | 1 | blocked_by_rules | — | 0/0 | 0/0 | — | — | — | — | — | — |
| gv1-26 | 1 | completed | — | 1/1 | 2/2 | missing-investigation: c03 (high); missing-investigation: rule:investigation_present; missing-capa: rule:capa_present; missing-impact: c02 (high) | — | — | major (expected major) | 036393a1de85 | 34eff98caaa8 |
| gv1-27 | 1 | completed | — | 1/1 | 0/0 | systemic-not-excluded: c02 (medium) | — | — | major (expected major) | 24ab2b9778e5 | 5eff8d588bf0 |
| gv1-28 | 1 | completed | — | 1/1 | 0/0 | weak-effectiveness: c02 (high) | — | — | major (expected major) | 698229a08cf6 | 3f2469b9c167 |
| gv1-29 | 1 | completed | — | 0/1 | 0/0 | — | — | — | — | c99456ab3d8f | 3f0444a7eed5 |
| gv1-30 | 1 | completed | — | 1/1 | 0/0 | sterility-assurance: c01 (high) | — | — | major (expected critical) | e6fbcbdc8a9e | 2a952886e33b |
