// Spanish catalog: the source of truth for keys. `en.ts` must match its shape exactly.
export const es = {
  common: {
    skipToContent: 'Saltar al contenido',
    home: 'Mezq, inicio',
    themeToDark: 'Activar tema oscuro',
    themeToLight: 'Activar tema claro',
    otherLanguage: 'English',
    otherLanguageLabel: 'Read this page in English',
    loading: 'Cargando…',
  },
  site: {
    title: 'Mezq · Soporte a la decisión para QA farmacéutico',
    description:
      'Mezq revisa desviaciones, investigaciones y CAPA ya redactadas y señala huecos, contradicciones y evidencias ausentes con citas verificables. La decisión es siempre de QA.',
    nav: {
      label: 'Secciones',
      how: 'Cómo funciona',
      principles: 'Principios',
      limits: 'Límites',
      signIn: 'Entrar',
    },
    hero: {
      eyebrow: 'Soporte a la decisión · QA farmacéutico',
      title: 'Soporte a la decisión para desviaciones, investigaciones y CAPA.',
      titleAccent: 'La decisión, siempre humana.',
      lede: 'Mezq lee los expedientes que tu equipo ya ha redactado y señala huecos, contradicciones y evidencias ausentes, cada uno con su cita verificable. QA revisa, decide y firma.',
      primary: 'Ver cómo funciona',
      secondary: 'Entrar',
      note: 'Piloto cerrado con equipos de QA en la Unión Europea.',
    },
    sample: {
      label: 'Ejemplo de revisión',
      caption: 'Ejemplo ilustrativo con datos sintéticos.',
      kind: 'Desviación',
      status: 'En revisión',
      title: 'Temperatura fuera de rango en la cámara fría C-3',
      related: 'Expedientes relacionados',
      findingsHeading: 'Hallazgos',
      findingsCount: '3 abiertos',
      source: 'Fuente',
      originRule: 'Regla',
      originAssisted: 'Asistido por IA',
      findings: [
        {
          type: 'Hueco',
          text: 'La causa raíz no explica por qué la alarma no se escaló en el turno de noche.',
        },
        {
          type: 'Contradicción',
          text: 'La hora de detección difiere entre el informe (02:40) y el registro de la cámara (01:55).',
        },
        {
          type: 'Evidencia ausente',
          text: 'La CAPA propuesta no define cómo se verificará su eficacia.',
        },
      ],
      decisionLabel: 'Decisión de QA',
      decisionStatus: 'Pendiente',
      decisionNote: 'Mezq no cierra el expediente.',
    },
    how: {
      eyebrow: 'Cómo funciona',
      title: 'Contrasta lo que ya está escrito',
      intro:
        'Mezq no redacta el expediente ni sustituye tu procedimiento. Trabaja sobre lo que tu equipo ya ha documentado y te dice dónde mirar.',
      steps: [
        {
          title: 'Aportas el expediente',
          text: 'La desviación, la investigación y la CAPA propuesta, con la evidencia que las respalda: registros de lote, informes y procedimientos.',
        },
        {
          title: 'Mezq lo contrasta',
          text: 'Aplica reglas deterministas y una revisión asistida frente a tus procedimientos y a la normativa aplicable. Cada hallazgo indica de dónde sale.',
        },
        {
          title: 'QA decide',
          text: 'Aceptas o descartas cada hallazgo y dejas constancia del motivo. Quién decidió, cuándo y sobre qué versión queda registrado.',
        },
      ],
    },
    principles: {
      eyebrow: 'Principios',
      title: 'Hecho para quien firma',
      items: [
        {
          title: 'Decisión humana',
          text: 'Mezq propone hallazgos; no aprueba, no cierra y no firma. La responsabilidad sigue en QA.',
        },
        {
          title: 'Evidencia verificable',
          text: 'Cada hallazgo remite al documento, la sección o la página de la que procede, para comprobarlo en segundos.',
        },
        {
          title: 'Trazabilidad',
          text: 'Cada revisión conserva la versión revisada, los hallazgos, las decisiones y quién las tomó.',
        },
        {
          title: 'Datos en la UE',
          text: 'Los documentos y su procesamiento permanecen en la Unión Europea, separados por organización.',
        },
      ],
    },
    limits: {
      eyebrow: 'Límites',
      title: 'Lo que Mezq no hace',
      intro: 'Los límites forman parte del producto. Están en el diseño, no en la letra pequeña.',
      items: [
        'No cierra desviaciones ni libera lotes.',
        'No sustituye la investigación ni el criterio de QA.',
        'No resuelve por ti la evidencia ambigua: la señala.',
        'No presenta un hallazgo sin indicar su origen.',
      ],
    },
    closing: {
      title: 'Piloto cerrado',
      text: 'Trabajamos con un número reducido de equipos de QA farmacéutico en la UE. La solicitud de acceso se abrirá en esta página.',
      action: 'Entrar',
    },
    footer: {
      tagline: 'Soporte a la decisión para QA farmacéutico.',
      legal: 'Legal',
      privacy: 'Privacidad',
      terms: 'Términos',
      subprocessors: 'Subencargados',
      security: 'Seguridad',
      soon: 'Próximamente',
      rights: '© 2026 Mezq',
    },
  },
  app: {
    title: 'Mezq',
    preview: 'Vista previa',
    previewHint: 'Sin sesión ni datos todavía.',
    nav: {
      label: 'Navegación principal',
      myWork: 'Mi trabajo',
    },
    org: {
      label: 'Organización',
      none: 'Sin organización',
      hint: 'Tus organizaciones aparecerán al iniciar sesión.',
    },
    user: {
      menu: 'Cuenta y preferencias',
      signedOut: 'Sesión no iniciada',
      language: 'Idioma',
      signOut: 'Cerrar sesión',
    },
    myWork: {
      title: 'Mi trabajo',
      description: 'Expedientes que tienes asignados para revisar o decidir.',
      emptyTitle: 'No tienes expedientes asignados',
      emptyText:
        'Cuando te asignen una desviación, una investigación o una CAPA, aparecerá aquí con su estado y su plazo.',
      emptyAction: 'Cómo funciona Mezq',
    },
  },
  errors: {
    errorCode: 'Error',
    notFoundTitle: 'Página no encontrada',
    notFoundText: 'La dirección no existe o ha cambiado.',
    errorTitle: 'No hemos podido mostrar esta página',
    errorText: 'Vuelve a intentarlo. Si el problema continúa, avisa a quien administra tu organización.',
    retry: 'Reintentar',
    home: 'Ir al inicio',
  },
};

export type Messages = typeof es;
