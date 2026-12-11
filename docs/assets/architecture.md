# reel-it architecture diagram

Source diagram for the README's Architecture section (GitHub renders Mermaid
natively). Dashed nodes are planned, not shipped in v0.1. See
[`docs/architecture.md`](../architecture.md) for the full stage table.

```mermaid
flowchart TD
  T[Topic brief] --> S1[Research<br/>scout · S1]
  S0[Reference study<br/>inspiration-analyst · S0, manual URLs] -.-> S1
  S1 --> S2[Fact-check<br/>fact-checker · S2]
  S2 --> G2{{Claims verified?}}
  G2 -->|drop nugget / fix wording| S1
  G2 -->|yes| S3[Concepts<br/>concept-lead · S3]
  S3 --> S3r[Concept judge<br/>concept-judge · S3r]
  S3r -->|shortlisted| S4a[Story<br/>story-writer · S4a]
  S2b[Mechanism hunt<br/>deeper-fact · S2b, optional] -.-> S4a
  S4a --> S4b{{Comprehension gate<br/>comprehension-check · S4b<br/>blind read of the prose}}
  S4b -->|REVISE| S4a
  S4b -->|PASS| S4[Script from the story<br/>script-writer · S4]
  S4 --> S5{{Script review panel · S5<br/>listener · fact-compliance<br/>engagement · continuity}}
  S5 -->|REVISE, max 3 rounds| S4
  S5 -->|PASS| S6[Scene plan<br/>scene-director · S6]
  S6 --> S6g{{Mechanical gates<br/>script defaults · prepare · bounds · props}}
  S6g -->|PASS| S7[Props if needed<br/>prop-artist · S7]
  S7 --> S8[Voice plan<br/>voice-director · S8]
  S8 --> S9[TTS + QA gates<br/>tools/tts · S9/S9g]
  S9 --> S10[Sound mix<br/>sound-designer · S10]
  S10 --> S11[Render<br/>Remotion template · S11]
  S11 --> S12{{Reel review<br/>reel-reviewer + pacing · S12}}
  S12 -->|blocking defect to owning stage| S4
  S12 -->|PASS| O[Reel + review notes]
  O --> S13[Human review · S13]
  S13 -.->|planned| S14[Policy gate + publisher<br/>official API · S14]
  S14 -.->|planned| S15[Engagement analyst · S15]
  S15 -.->|planned signals| L[Learning loop<br/>distiller S16 → regression-eval S17]
  S13 --> L
  L -->|approved lessons only| S4
  PK[(Channel pack<br/>characters · language · sources · theme · voices)] -.-> S1
  PK -.-> S4
  PK -.-> S8
  PK -.-> S11
```
