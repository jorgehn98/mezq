import type { Role } from '@mezq/contracts/orgs';
import type { MailMessage } from '../../kernel/mail/mailer.ts';

type Locale = 'es' | 'en';

const ROLE_NAMES: Record<Locale, Record<Role, string>> = {
  es: { org_admin: 'administrador', auditor: 'auditor (solo lectura)', qa_reviewer: 'revisor QA', qa_approver: 'aprobador QA' },
  en: { org_admin: 'administrator', auditor: 'auditor (read only)', qa_reviewer: 'QA reviewer', qa_approver: 'QA approver' },
};

const roleList = (locale: Locale, roles: readonly Role[]) => roles.map((r) => ROLE_NAMES[locale][r]).join(locale === 'es' ? ' y ' : ' and ');

/**
 * The invitation mail. The link carries the single-use token in its fragment, which never reaches a
 * server log; opening it consumes nothing until the user accepts on the page (ORG-D5).
 */
export function invitationMail(to: { email: string; locale: Locale }, organization: string, roles: readonly Role[], link: string): MailMessage {
  const text =
    to.locale === 'es'
      ? `Hola:\n\nTe han invitado a unirte a ${organization} en Mezq como ${roleList('es', roles)}. Abre este enlace en las próximas 72 horas para aceptar la invitación:\n\n${link}\n\nSi no esperabas esta invitación, ignora este mensaje.\n`
      : `Hello,\n\nYou have been invited to join ${organization} on Mezq as ${roleList('en', roles)}. Open this link within the next 72 hours to accept the invitation:\n\n${link}\n\nIf you did not expect this invitation, ignore this message.\n`;
  return {
    to: [{ email: to.email }],
    subject: to.locale === 'es' ? `Invitación a ${organization} en Mezq` : `Invitation to ${organization} on Mezq`,
    text,
  };
}

/** Tells an organization's administrators that a member's account was locked (IDN-D5, ORG-D7). */
export function lockNoticeMail(
  to: { email: string; name: string }[],
  locale: Locale,
  organization: string,
  member: { name: string; email: string },
): MailMessage {
  const text =
    locale === 'es'
      ? `Hola:\n\nLa cuenta de ${member.name} (${member.email}) en Mezq se ha bloqueado tras cinco intentos de acceso fallidos seguidos.\n\nComo administrador de ${organization}, puedes desbloquearla en Miembros, indicando el motivo, después de confirmar con esa persona que los intentos fueron suyos. Si no lo fueron, alguien puede estar intentando entrar con su cuenta.\n`
      : `Hello,\n\nThe Mezq account of ${member.name} (${member.email}) was locked after five failed sign-in attempts in a row.\n\nAs an administrator of ${organization}, you can unlock it in Members, stating the reason, once you have confirmed with that person that the attempts were theirs. If they were not, someone may be trying to sign in with their account.\n`;
  return {
    to: to.map((a) => ({ email: a.email, name: a.name })),
    subject: locale === 'es' ? `Cuenta bloqueada en ${organization}` : `Account locked in ${organization}`,
    text,
  };
}

/**
 * Tells the platform's operators that an organization has no administrator left who can sign in: they
 * alone can unlock one (ORG-D7). Identifiers and the organization's name only, in both languages, so
 * one message reaches them all.
 */
export function noAdministratorMail(to: { email: string; name: string }[], about: { organization: { id: string; name: string }; userId: string }, link: string): MailMessage {
  const { organization, userId } = about;
  return {
    to,
    subject: `${organization.name}: sin administración que pueda entrar / no administrator who can sign in`,
    text:
      `Se ha bloqueado una cuenta de ${organization.name} y nadie con rol de administración puede desbloquearla.\n\nOrganización: ${organization.id}\nCuenta: ${userId}\n\nCuando la organización confirme quién hizo los intentos, desbloquéala desde la consola:\n\n${link}\n\n` +
      `---\n\nAn account of ${organization.name} was locked and no administrator is left who can unlock it.\n\nOrganization: ${organization.id}\nAccount: ${userId}\n\nOnce the organization confirms who made the attempts, unlock it from the console:\n\n${link}\n`,
  };
}