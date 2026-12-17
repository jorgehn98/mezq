import type { Messages } from './es.ts';

export const en: Messages = {
  common: {
    skipToContent: 'Skip to content',
    home: 'Mezq, home',
    themeToDark: 'Switch to dark theme',
    themeToLight: 'Switch to light theme',
    otherLanguage: 'Español',
    otherLanguageLabel: 'Leer esta página en español',
    loading: 'Loading…',
  },
  site: {
    title: 'Mezq · Decision support for pharmaceutical QA',
    description:
      'Mezq reviews drafted deviations, investigations and CAPA and flags gaps, contradictions and missing evidence with verifiable citations. The decision always stays with QA.',
    nav: {
      label: 'Sections',
      how: 'How it works',
      principles: 'Principles',
      limits: 'Limits',
      signIn: 'Sign in',
    },
    hero: {
      eyebrow: 'Decision support · Pharmaceutical QA',
      title: 'Decision support for deviations, investigations and CAPA.',
      titleAccent: 'The decision stays human.',
      lede: 'Mezq reads the records your team has already drafted and flags gaps, contradictions and missing evidence, each with a verifiable citation. QA reviews, decides and signs.',
      primary: 'See how it works',
      secondary: 'Sign in',
      note: 'Closed pilot with QA teams in the European Union.',
    },
    sample: {
      label: 'Sample review',
      caption: 'Illustrative example with synthetic data.',
      kind: 'Deviation',
      status: 'In review',
      title: 'Temperature excursion in cold room C-3',
      related: 'Related records',
      findingsHeading: 'Findings',
      findingsCount: '3 open',
      source: 'Source',
      originRule: 'Rule',
      originAssisted: 'AI-assisted',
      findings: [
        {
          type: 'Gap',
          text: 'The root cause does not explain why the alarm was not escalated on the night shift.',
        },
        {
          type: 'Contradiction',
          text: 'The detection time differs between the report (02:40) and the cold-room log (01:55).',
        },
        {
          type: 'Missing evidence',
          text: 'The proposed CAPA does not define how its effectiveness will be verified.',
        },
      ],
      decisionLabel: 'QA decision',
      decisionStatus: 'Pending',
      decisionNote: 'Mezq does not close the record.',
    },
    how: {
      eyebrow: 'How it works',
      title: 'It checks what is already written',
      intro:
        'Mezq does not draft the record or replace your procedure. It works on what your team has already documented and tells you where to look.',
      steps: [
        {
          title: 'You provide the record',
          text: 'The deviation, the investigation and the proposed CAPA, with the evidence behind them: batch records, reports and procedures.',
        },
        {
          title: 'Mezq cross-checks it',
          text: 'It applies deterministic rules and an assisted review against your procedures and the applicable regulations. Every finding states where it comes from.',
        },
        {
          title: 'QA decides',
          text: 'You accept or dismiss each finding and record why. Who decided, when and on which version is kept on record.',
        },
      ],
    },
    principles: {
      eyebrow: 'Principles',
      title: 'Built for the person who signs',
      items: [
        {
          title: 'Human decision',
          text: 'Mezq proposes findings; it does not approve, close or sign. Responsibility stays with QA.',
        },
        {
          title: 'Verifiable evidence',
          text: 'Every finding points to the document, section or page it comes from, so it can be checked in seconds.',
        },
        {
          title: 'Traceability',
          text: 'Every review keeps the reviewed version, the findings, the decisions and who made them.',
        },
        {
          title: 'Data in the EU',
          text: 'Documents and their processing stay in the European Union, separated by organisation.',
        },
      ],
    },
    limits: {
      eyebrow: 'Limits',
      title: 'What Mezq does not do',
      intro: 'The limits are part of the product. They are in the design, not in the small print.',
      items: [
        'It does not close deviations or release batches.',
        'It does not replace the investigation or QA judgement.',
        'It does not settle ambiguous evidence for you: it flags it.',
        'It never presents a finding without its origin.',
      ],
    },
    closing: {
      title: 'Closed pilot',
      text: 'We work with a small number of pharmaceutical QA teams in the EU. Access requests will open on this page.',
      action: 'Sign in',
    },
    footer: {
      tagline: 'Decision support for pharmaceutical QA.',
      legal: 'Legal',
      privacy: 'Privacy',
      terms: 'Terms',
      subprocessors: 'Subprocessors',
      security: 'Security',
      soon: 'Coming soon',
      rights: '© 2026 Mezq',
    },
  },
  app: {
    title: 'Mezq',
    preview: 'Preview',
    previewHint: 'No session or data yet.',
    nav: {
      label: 'Main navigation',
      myWork: 'My work',
    },
    org: {
      label: 'Organisation',
      none: 'No organisation',
      hint: 'Your organisations will appear once you sign in.',
    },
    user: {
      menu: 'Account and preferences',
      signedOut: 'Not signed in',
      language: 'Language',
      signOut: 'Sign out',
    },
    myWork: {
      title: 'My work',
      description: 'Records assigned to you for review or decision.',
      emptyTitle: 'No records assigned to you',
      emptyText:
        'When a deviation, investigation or CAPA is assigned to you, it will appear here with its status and due date.',
      emptyAction: 'How Mezq works',
    },
  },
  errors: {
    errorCode: 'Error',
    notFoundTitle: 'Page not found',
    notFoundText: 'The address does not exist or has changed.',
    errorTitle: 'We could not show this page',
    errorText: 'Try again. If the problem persists, contact your organisation administrator.',
    retry: 'Try again',
    home: 'Go to home',
  },
};
