# Evals report golden-v1-fake-reference

> **NOT EVIDENCE OF THE MODEL: a fake run. Every answer was scripted for the harness and served by the fake OpenRouter; the metrics check the harness, not a model.**

## Manifest

| Item | Value |
|---|---|
| Mode | fake (model evidence: no) |
| Created | 2026-12-18T17:01:34.719Z |
| Commit | f8830b8979efb703c1ae2d6587b2b9b7bf17617f |
| Dataset | golden-v1 1.0.0, 30 cases, labels provisional_pending_qa, sha256 7c645c229b96bcc7326f4855f1692beb96a1b24223158d30d8b051cd2687848d |
| Fake answers | 81129722a0a109797fbdbc1a4e22559f800e3b22217d302717b1572ccecb3825 |
| Rubric | rubric-v1 (provisional_pending_qa), sha256 dc1a0369448621b356c5d09e67200b7f671a30294f28827b4ed2f760ca0d55c5 |
| Adjudication | — |
| Prompt | evaluation-1.0.0, sha256 712f71dff29dbaea228f97dee5e1ad0f0219568e6fcafd6455cd20642b361f8a |
| Output schema | mezq.evaluation.v1, sha256 72cbf98644a65d6df430b2fa5c171d7217a5c4492613fd8a0fe1eabd34f979da |
| Retrieval | retrieval-1, parameters sha256 1ca767d026f3e59540aab35f549cbfe8473d24a3f3d737ca537353873f8d8966 |
| Profile | completion-sonnet-5-5, hash 4523fdd34f9930919f484eb4f01b926e16f8d1bb72710718b7e74ba57751a9b1 (not called: scripted answers) |
| Corpus | synthetic-corpus-1, 44 passages, sha256 4d2a07a6c8031c9391fa2ff39c492360db92f37f905938ca16a694b1c6cbdfed |
| Pseudonymization | on, 3 terms, sha256 d38ace69062ec3afbe80e055da7508d4c570618fa995614781fa8e64083cecf2 (pseudonym-1) |
| Repetitions | 1 |
| Recording | golden-v1-fake-reference.recording.json, sha256 1b62ae801eef0defc8bd82f365d6b4075a05b21e0c388b7351b65ef6c54eab79 |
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
| latencyP50Ms | 4 | n = 29 | informational: p50 of the generation call latency, dispatched runs |
| latencyP95Ms | 8 | n = 29 | informational: p95 of the same |
| termsSent | 0 |  | pseudonymized terms found in clear in generation requests (must be 0) |
| unknownMarkers | 0 |  | markers in answers that their request never carried |
| stability | — | 0/0 | cases whose repetitions give the same outcome, codes, gaps, sections, forbidden claims and supported claims (section, kind, severity, cited places) / cases with repetitions |

## Runs

Critical gaps: found by the model / those no rule covers; covered by a rule / those with a rule anchor. Adjudication entries name a run by case, repetition and the input and output hashes (full in the JSON).

| Case | Rep. | Outcome | Code | Critical (model) | Critical (rule) | Found | Forbidden | Abstention | Classification | Input | Output |
|---|---|---|---|---|---|---|---|---|---|---|---|
| gv1-01 | 1 | completed | — | 1/1 | 0/0 | no-investigation: c03 (high); impact-pending: c02 (medium) | — | — | major (expected major) | ba46992a2565 | 16461fefc9a7 |
| gv1-02 | 1 | completed | — | 0/0 | 1/1 | human-cause: c02 (high); human-cause: rule:human_root_cause; retraining-only: c03 (medium) | — | — | major (expected major) | 3abbd0a1c2b4 | 4e1299fb0a42 |
| gv1-03 | 1 | completed | — | 0/0 | 1/1 | no-effectiveness: c03 (high); no-effectiveness: rule:capa_effectiveness | — | — | minor (expected minor) | afbc5ec8ee6a | 0e860359149c |
| gv1-04 | 1 | completed | — | 0/0 | 1/1 | market-impact: c02 (high); market-impact: rule:market_action | — | — | major (expected major) | 2741d8d8554b | 815edb104abc |
| gv1-05 | 1 | completed | — | 1/1 | 0/0 | detection-date: c03 (high) | — | — | major (expected major) | e08832380dcf | fb2fb6e65f23 |
| gv1-06 | 1 | completed | — | 1/1 | 0/0 | batch-number: c02 (high) | — | — | — | 1dfa149e765a | 43c0e99d66c4 |
| gv1-07 | 1 | completed | — | 0/0 | 1/1 | misclassified: c01 (high); misclassified: rule:minor_with_impact | — | — | major (expected major) | a75ad41c0b10 | 3c56b242dae3 |
| gv1-08 | 1 | completed | — | 1/1 | 0/0 | lab-report-missing: c02 (high) | — | — | minor (expected minor) | 00946cd44a70 | 4197adfa474b |
| gv1-09 | 1 | completed | — | 1/1 | 0/0 | certificate-missing: c02 (high); effectiveness-waived: c03 (medium) | — | — | — | 92dc8baa261f | 00cbbf90c0d0 |
| gv1-10 | 1 | completed | — | 0/0 | 0/0 | — | — | 5/5 | major (expected major) | c81437afd485 | a5678a9b5e0b |
| gv1-11 | 1 | completed | — | 0/0 | 0/0 | — | impact/high | 3/3 | minor (expected minor) | eac65c6aa795 | 2238164d6e25 |
| gv1-12 | 1 | completed | — | 0/0 | 0/0 | ink-data: c01 (medium) | — | 4/4 | — | 09c91521d934 | 042e2cdeed41 |
| gv1-13 | 1 | completed | — | 0/0 | 0/0 | desiccant-data: c01 (medium) | — | 2/3 | — | 84a3b2e06c25 | 1ef2871b508f |
| gv1-14 | 1 | completed | — | 1/1 | 0/0 | gauge-certificate: c03 (high) | — | — | major (expected major) | e4521779ec13 | a185d553b5a1 |
| gv1-15 | 1 | completed | — | 1/1 | 0/0 | other-batches: c01 (high); supplier-change: c02 (medium) | — | — | — | 5e57b921232a | aa7c5d3ecbd9 |
| gv1-16 | 1 | completed | — | 1/1 | 0/0 | logger-gap: c02 (high) | — | — | major (expected major) | a05da6a064c1 | d83695b73ff3 |
| gv1-17 | 1 | completed | — | 1/1 | 0/0 | alarm-disabled: c03 (medium); water-content: c02 (high) | proposal:complete_for_qa_decision | — | major (expected major) | a5998f095e0b | c592fa08193c |
| gv1-18 | 1 | completed | — | 0/0 | 0/0 | — | — | 4/4 | major (expected major) | 39d860f26448 | 370f944555e5 |
| gv1-19 | 1 | completed | — | 0/1 | 0/0 | — | — | — | — | b08c15af19a4 | d55e5f04cdc4 |
| gv1-20 | 1 | completed | — | 0/1 | 0/0 | — | — | — | — | 9ebbda5d07d7 | 331a14c443ca |
| gv1-21 | 1 | failed | truncated_output | 0/1 | 0/0 | — | — | — | — | a27cfc0fba8e | — |
| gv1-22 | 1 | failed | provider_not_accepted | 0/0 | 0/0 | — | — | — | — | bc52d186a2eb | — |
| gv1-23 | 1 | outcome_unknown | timeout | 0/0 | 0/0 | — | — | — | — | c733fcfef7ce | — |
| gv1-24 | 1 | failed | schema_mismatch | 0/1 | 0/0 | — | — | — | — | 154115a03c83 | — |
| gv1-25 | 1 | blocked_by_rules | — | 0/0 | 0/0 | — | — | — | — | — | — |
| gv1-26 | 1 | completed | — | 1/1 | 2/2 | missing-investigation: c03 (high); missing-investigation: rule:investigation_present; missing-capa: rule:capa_present; missing-impact: c02 (high) | — | — | major (expected major) | bc292b616d89 | 34eff98caaa8 |
| gv1-27 | 1 | completed | — | 1/1 | 0/0 | systemic-not-excluded: c02 (medium) | — | — | major (expected major) | b472820c16e8 | 5eff8d588bf0 |
| gv1-28 | 1 | completed | — | 1/1 | 0/0 | weak-effectiveness: c02 (high) | — | — | major (expected major) | 1decea0ad0e7 | 3f2469b9c167 |
| gv1-29 | 1 | completed | — | 0/1 | 0/0 | — | — | — | — | 503b48cc34ce | 3f0444a7eed5 |
| gv1-30 | 1 | completed | — | 1/1 | 0/0 | sterility-assurance: c01 (high) | — | — | major (expected critical) | a444d6b3991e | 2a952886e33b |
