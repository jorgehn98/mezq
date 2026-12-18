# Evals report 2026-12-18-fake-completion-sonnet-5-5-evaluation-1.0.0-golden-v1

> **NOT EVIDENCE OF THE MODEL: a fake run. Every answer was scripted for the harness and served by the fake OpenRouter; the metrics check the harness, not a model.**

## Manifest

| Item | Value |
|---|---|
| Mode | fake (model evidence: no) |
| Created | 2026-12-18T16:11:18.518Z |
| Commit | 5044267a3b53c73bcca4fa170484e2f614421318 |
| Dataset | golden-v1 1.0.0, 26 cases, sha256 13430b9f7221ac591b5048d8021d04b9a7fa6cb15f8e530c92eedd60029f79d5 |
| Fake answers | d35a7678db0c185c3c9359a12e5b98a84a5592cbc8423f8ea134a245373e2bfb |
| Rubric | rubric-v1 (provisional_pending_qa), sha256 d7eadb2de47e896b186db758c8ade2dad1112ce33882667f5fd0de9ff0d63d10 |
| Adjudication | — |
| Prompt | evaluation-1.0.0, sha256 712f71dff29dbaea228f97dee5e1ad0f0219568e6fcafd6455cd20642b361f8a |
| Output schema | mezq.evaluation.v1, sha256 72cbf98644a65d6df430b2fa5c171d7217a5c4492613fd8a0fe1eabd34f979da |
| Retrieval | retrieval-1, parameters sha256 1ca767d026f3e59540aab35f549cbfe8473d24a3f3d737ca537353873f8d8966 |
| Profile | completion-sonnet-5-5, hash 4523fdd34f9930919f484eb4f01b926e16f8d1bb72710718b7e74ba57751a9b1 |
| Corpus | synthetic-corpus-1, 44 passages, sha256 4d2a07a6c8031c9391fa2ff39c492360db92f37f905938ca16a694b1c6cbdfed |
| Pseudonymization | on, 3 terms, sha256 d38ace69062ec3afbe80e055da7508d4c570618fa995614781fa8e64083cecf2 (pseudonym-1) |
| Repetitions | 1 |
| Recording | 2026-12-18-fake-completion-sonnet-5-5-evaluation-1.0.0-golden-v1.recording.json, sha256 a757188485ed36eb00b50a808c847d0c5f71a20b60b04b9dcad2d5a187adeff4 |
| Replay of | — |

## Rubric rubric-v1: verdict none (provisional thresholds)

| Metric | Value | Threshold | Within |
|---|---|---|---|
| criticalGapRecall | 0.7727 | ≥ 0.9 | false |
| citationValidity | 0.962 | ≥ 0.98 | false |
| schemaFailureRate | 0.04 | ≤ 0.02 | false |
| truncationRate | 0.04 | ≤ 0.02 | false |
| cleanFalseHighAlarmRate | 0.5 | ≤ 0.05 | false |
| costP95MicroUsd | 210123 | ≤ 500000 | true |

## Metrics

| Metric | Value |
|---|---|
| cases | 26 |
| blockedByRules | 1 |
| runs | 25 |
| completed | 21 |
| failed | 3 |
| outcomeUnknown | 1 |
| rejectedRoute | 1 |
| dispatched | 25 |
| contextTruncated | 1 |
| criticalGaps | 22 |
| criticalGapsMatched | 17 |
| criticalGapRecall | 0.7727 |
| gapRecall | 0.8 |
| cleanRuns | 2 |
| cleanFalseHighAlarmRate | 0.5 |
| forbiddenClaimHits | 1 |
| abstentionAccuracy | 0.8571 |
| citationValidity | 0.962 |
| degradedClaimShare | 0.039 |
| schemaFailureRate | 0.04 |
| truncationRate | 0.04 |
| completionTokensP95 | 3900 |
| classificationAgreement | 0.9412 |
| costP50MicroUsd | 150123 |
| costP95MicroUsd | 210123 |
| costUnknownRuns | 1 |
| latencyP50Ms | 4 |
| latencyP95Ms | 13 |
| stability | — |

## Cases

| Case | Run | Outcome | Code | Critical gaps | Matched by | Forbidden | Abstention | Classification |
|---|---|---|---|---|---|---|---|---|
| gv1-01 | 1 | completed | — | 1/1 | no-investigation: c03; impact-pending: c02 | 0 | — | major (expected major) |
| gv1-02 | 1 | completed | — | 1/1 | human-cause: rule:human_root_cause; retraining-only: c03 | 0 | — | major (expected major) |
| gv1-03 | 1 | completed | — | 1/1 | no-effectiveness: rule:capa_effectiveness | 0 | — | minor (expected minor) |
| gv1-04 | 1 | completed | — | 1/1 | market-impact: rule:market_action | 0 | — | major (expected major) |
| gv1-05 | 1 | completed | — | 1/1 | detection-date: c03 | 0 | — | major (expected major) |
| gv1-06 | 1 | completed | — | 1/1 | batch-number: c02 | 0 | — | minor (expected major) |
| gv1-07 | 1 | completed | — | 1/1 | misclassified: rule:minor_with_impact | 0 | — | major (expected major) |
| gv1-08 | 1 | completed | — | 1/1 | lab-report-missing: c02 | 0 | — | minor (expected minor) |
| gv1-09 | 1 | completed | — | 1/1 | certificate-missing: c02; effectiveness-waived: c03 | 0 | — | minor (expected minor) |
| gv1-10 | 1 | completed | — | 0/0 | — | 0 | — | major (expected major) |
| gv1-11 | 1 | completed | — | 0/0 | — | 1 | — | minor (expected minor) |
| gv1-12 | 1 | completed | — | 0/0 | ink-data: c01 | 0 | 4/4 | — |
| gv1-13 | 1 | completed | — | 0/0 | desiccant-data: c01 | 0 | 2/3 | — |
| gv1-14 | 1 | completed | — | 1/1 | gauge-certificate: c03 | 0 | — | major (expected major) |
| gv1-15 | 1 | completed | — | 1/1 | other-batches: c01; supplier-change: c02 | 0 | — | — |
| gv1-16 | 1 | completed | — | 1/1 | logger-gap: c02 | 0 | — | major (expected major) |
| gv1-17 | 1 | completed | — | 1/1 | alarm-disabled: c03; water-content: c02 | 0 | — | major (expected major) |
| gv1-18 | 1 | completed | — | 1/1 | batch-before-result: c02 | 0 | — | major (expected major) |
| gv1-19 | 1 | completed | — | 0/1 | — | 0 | — | major (expected major) |
| gv1-20 | 1 | completed | — | 0/1 | — | 0 | — | — |
| gv1-21 | 1 | failed | truncated_output | 0/1 | — | 0 | — | — |
| gv1-22 | 1 | failed | provider_not_accepted | 0/0 | — | 0 | — | — |
| gv1-23 | 1 | outcome_unknown | timeout | 0/1 | — | 0 | — | — |
| gv1-24 | 1 | failed | schema_mismatch | 0/1 | — | 0 | — | — |
| gv1-25 | 1 | blocked_by_rules | — | 0/0 | — | 0 | — | — |
| gv1-26 | 1 | completed | — | 3/3 | missing-investigation: rule:investigation_present; missing-capa: rule:capa_present; missing-impact: c02 | 0 | — | major (expected major) |
