import { index, layout, route, type RouteConfig } from '@react-router/dev/routes';

export default [
  // The server answers `/` with a redirect by Accept-Language; this route covers `pnpm dev`.
  index('site/language-redirect.tsx'),
  route('es', 'site/landing.tsx', { id: 'landing-es' }),
  route('en', 'site/landing.tsx', { id: 'landing-en' }),
  // The app (SPA). The sign-in screens stand alone; everything else needs an active session (layout).
  route('app', 'app/app.tsx', [
    route('login', 'app/auth/login.tsx'),
    route('verify', 'app/auth/verify.tsx'),
    route('enroll', 'app/auth/enroll.tsx'),
    route('recover', 'app/auth/recover.tsx'),
    route('invite', 'app/auth/invite.tsx'),
    layout('app/layout.tsx', [
      index('app/home.tsx'),
      route('ops', 'app/ops/organizations.tsx'),
      route('ops/:id', 'app/ops/organization.tsx'),
      route('corpus', 'app/ops/corpus.tsx'),
      route('corpus/releases/:id', 'app/ops/corpus-release.tsx'),
      route('account/password', 'app/account/password.tsx'),
      route('o/:slug', 'app/org/organization.tsx', [
        index('app/my-work.tsx'),
        route('members', 'app/org/members.tsx'),
        route('invitations', 'app/org/invitations.tsx'),
        route('audit', 'app/org/audit.tsx'),
        route('documents', 'app/org/documents.tsx'),
        route('documents/:documentId', 'app/org/document.tsx'),
        route('cases', 'app/org/cases/cases.tsx'),
        route('cases/new', 'app/org/cases/case-new.tsx'),
        route('cases/:caseId', 'app/org/cases/case.tsx', [
          index('app/org/cases/case-content.tsx'),
          route('evaluation', 'app/org/cases/evaluation.tsx'),
          route('review', 'app/org/cases/review.tsx'),
          route('history', 'app/org/cases/case-history.tsx'),
          route('audit', 'app/org/cases/case-audit.tsx'),
        ]),
        route('ai-usage', 'app/org/ai-usage.tsx'),
        route('pseudonym-terms', 'app/org/pseudonym-terms.tsx'),
      ]),
    ]),
  ]),
  route('*', 'site/not-found.tsx'),
] satisfies RouteConfig;
