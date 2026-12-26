# Sistema de diseño de Mezq

Fuente de verdad del diseño de `apps/web`. Si el código y este documento discrepan, se actualizan los dos en el mismo cambio. Los valores viven en un único fichero de tokens (`apps/web/src/styles/tokens.css`); aquí se explica qué significan y cómo se usan.

## 1. Principios

Mezq es soporte a la decisión para QA farmacéutico: lee desviaciones, investigaciones y CAPA ya redactadas y señala omisiones, contradicciones y evidencias ausentes. Quien decide y firma es siempre una persona de QA. La interfaz tiene que transmitirlo sin decirlo a gritos.

- **Rigurosa.** Cada dato tiene su origen visible: identificadores, versiones y citas en monoespaciada, siempre cerca de lo que afirman.
- **Tranquila.** Superficies cálidas y de bajo contraste entre sí, contraste alto en el texto, pocos colores a la vez. Pensada para sesiones largas de revisión.
- **Inspeccionable.** Densidad informativa sin ruido: filas y separadores antes que tarjetas, jerarquía por tipografía y espacio antes que por color.
- **La decisión es humana.** Los estados de decisión son explícitos y prominentes. Nada en la interfaz sugiere que Mezq aprueba, cierra o firma.
- **El color nunca va solo.** Estado, severidad y selección se expresan con texto (y a veces forma); el color solo lo refuerza.

### Evitar

Cruces médicas, píldoras, moléculas, escudos, logos con check, "sparkles" de IA, neón, glassmorphism, degradados genéricos azul/morado de SaaS, fotografía de stock e ilustraciones decorativas. Tampoco lenguaje de aprobación automática ("Mezq valida", "aprobado por IA").

## 2. Marca

El logo es el wordmark en minúsculas `mezq`:

- `m`, `e` y `q` en IBM Plex Sans Medium, un solo color; la `z` en IBM Plex Mono Medium, en latón apagado. Es la única letra diferenciada.
- No se alteran los contornos, no se recolocan letras a ojo, no se añaden nodos ni se convierte la `z` en molécula o diagrama.
- Espacio libre: al menos la altura de las mayúsculas alrededor. Ancho mínimo digital: 88 px.
- En la interfaz se dibuja con `<Wordmark>` (`src/components/wordmark.tsx`), que usa los contornos canónicos: `m e q` toman el color del texto y la `z` el token `--brand`, así sigue al tema.
- Ficheros canónicos en `apps/web/public/brand/`: `mezq-wordmark-dark.svg` (sobre fondo claro), `mezq-wordmark-light.svg` (sobre fondo oscuro) y `mezq-mark.svg` (la `z`, usada como favicon; no sustituye al wordmark donde cabe).
- El latón es de marca: la `z`, pequeñas marcas editoriales (guiones, numeración de pasos, etiquetas superiores). Nunca indica estado ni aviso.

## 3. Color

Todos los colores son tokens semánticos definidos en `tokens.css` para `:root` (claro) y `.dark`, y expuestos a Tailwind con el mismo nombre (`bg-background`, `text-muted-foreground`, `bg-warning-surface`...). Ningún componente ni página usa valores de color literales; la única excepción es el fondo blanco del QR de TOTP, porque los lectores necesitan módulos oscuros sobre fondo claro también en el tema oscuro.

| Token | Claro | Oscuro | Uso |
|---|---|---|---|
| `background` | `#f6f4ef` hueso | `#0f1614` | Lienzo de página |
| `foreground` | `#16201e` tinta | `#e9e7e0` | Texto principal |
| `card` / `popover` | `#fcfbf9` papel | `#151e1c` / `#1b2624` | Paneles, barra lateral, menús |
| `muted` | `#eeebe4` | `#1b2523` | Pozos, filas de metadatos, esqueletos |
| `muted-foreground` | `#535e5a` | `#a2aca8` | Texto secundario (sigue siendo AA) |
| `primary` | `#123b35` petróleo | `#9ccfc2` mineral claro | Acción principal, una por vista |
| `accent` | `#e3eae7` | `#22302d` | Hover, elemento activo de navegación, opción resaltada |
| `border` | `#dcd8ce` | `#2b3734` | Separadores y contornos de panel |
| `input` | `#8f897c` | `#6f7b77` | Contorno de controles (≥3:1 con el lienzo) |
| `ring` / `link` | `#2c6a61` | `#8fc7ba` | Foco y enlaces |
| `brand` | `#b4864b` latón | `#c79a5b` | La `z` y marcas editoriales |
| `brand-foreground` | `#7d5a26` | `#d4a868` | Texto en latón (etiquetas), AA |
| `destructive` | `#a3302a` | `#f1a196` | Acciones destructivas (nunca latón). El botón `destructive` (texto sobre su tinte al 10 % en claro y 20 % en oscuro) y el del puntero encima (15 % y 24 %) superan 4.5:1 sobre lienzo, papel y menú; lo mide el test de contraste. Su foco es el mismo anillo `ring` que el del resto. |
| `scrim` | tinta al 45 % | negro al 60 % | Fondo tras un diálogo modal: oscurece en los dos temas |

Estados: cada uno tiene texto, superficie y borde (`success`, `warning`, `danger`, `info`, `neutral` + `-surface` y `-border`). Tonos apagados, sin saturación de alarma. Todos los pares de texto superan 4.5:1 en ambos temas (medido: el más bajo es `muted-foreground` sobre `muted`, 5.7:1 en claro).

Uso de estados en el dominio:

| Estado | Ejemplos |
|---|---|
| `info` | En revisión, evidencia ausente |
| `warning` | Omisión, plazo próximo |
| `danger` | Contradicción, bloqueado, error |
| `success` | Aceptado, completado |
| `neutral` | Pendiente de decisión, borrador |
| `outline` | Metadatos y avisos menores ("Vista previa", "Próximamente") |

## 4. Temas

- Claro y oscuro con el mismo contrato de tokens; nunca se duplica un estilo por tema. La variante `dark:` de Tailwind se activa con la clase `.dark` en `<html>`.
- La elección explícita se guarda en `localStorage` (`mezq.theme`); sin elección se sigue `prefers-color-scheme` y sus cambios.
- Un script en `<head>` (`THEME_SCRIPT` en `src/lib/theme.ts`) aplica la clase antes del primer pintado. El servidor lo permite por hash en la CSP, como el resto de scripts en línea.
- `color-scheme` se fija por tema para que los controles nativos coincidan.
- Con el almacenamiento del navegador bloqueado no hay elección explícita: también se sigue la preferencia del sistema.
- El conmutador (`<ThemeToggle>`) es un botón con nombre de acción ("Activar tema oscuro"); el icono se decide por CSS, así es correcto antes de hidratar.

## 5. Tipografía

IBM Plex autoalojada (SIL OFL 1.1; procedencia en `src/styles/fonts/SOURCE.txt`): Sans 400/500/600 y Mono 400/500. Se precargan Sans 400 y 500.

| Clase | Tamaño / interlineado | Uso |
|---|---|---|
| `text-xs` | 13/18 | Metadatos, identificadores, etiquetas de estado. Mínimo absoluto. |
| `text-sm` | 14/22 | Texto por defecto de la app: controles, tablas, descripciones |
| `text-base` | 16/26 | Prosa de lectura, textos de sección |
| `text-lg` | 18/28 | Entradillas, títulos de bloque |
| `text-xl`–`text-2xl` | 21/30 – 26/34 | Títulos de página de la app (`text-2xl`) |
| `text-3xl` | 32/40 | Títulos de sección pública |
| `text-4xl`–`text-5xl` | 42/50 – 54/62 | Solo el `h1` de la portada |

- Títulos en peso 500 con `tracking-tight` (o `tracking-tighter` a partir de 4xl); 600 solo para encabezados pequeños de bloque.
- Monoespaciada para identificadores (`DEV-2026-0142`), citas (`INV-0142 §4.2`), versiones y hashes.
- `.eyebrow`: etiqueta en mono, mayúsculas, `tracking-label` y color `brand-foreground`, encima de un título. Es el único uso permitido de mayúsculas sostenidas.
- Mayúscula solo inicial en títulos y botones. Medida de lectura: 55–70 caracteres (`max-w-[34rem]`–`[38rem]`). `text-balance` en títulos.

## 6. Espaciado y retícula

- Escala de 4 px de Tailwind (`--spacing: 0.25rem`); no se inventan medidas sueltas salvo anchos de retícula.
- **Sitio público:** contenedor `max-w-[75rem]` (1200 px) con `px-5` / `sm:px-8`; retícula de 12 columnas desde `lg` (1024 px) que colapsa a una columna, nunca se estrecha. Secciones `py-20` y `lg:py-28`, separadas por un filete.
- **App:** barra lateral de `16rem` desde `lg`; barra superior `h-14`; contenido `max-w-[72rem]` con `px-4 / sm:px-6 / lg:px-8` y `py-8 / lg:py-10`. En móvil la barra lateral se convierte en cabecera + navegación horizontal.
- Cada página de la app empieza con un único `h1` y una línea que dice qué contiene, separados del contenido por un filete.

## 7. Forma y elevación

- Radios: `rounded-sm` 4 px (chips de estado), `rounded-md` 6 px (controles), `rounded-lg` 8 px (paneles), `rounded-xl` 10 px (superficies grandes). Nada de píldoras salvo avatares.
- Bordes y superficies tonales antes que sombras. `shadow-overlay` es la única sombra: menús, diálogos y una única vista previa dominante.
- No se anidan tarjetas: dentro de un panel se usan filas y separadores.

## 8. Componentes

Base: shadcn/ui en su variante Base UI (`style: base-vega`), copiada en `apps/web/src/components/ui` y adaptada a estos tokens. Solo existen los que se usan.

| Componente | Dónde | Reglas |
|---|---|---|
| `Button` / `buttonVariants` | `ui/button.tsx` | `default` (primaria, una por vista), `outline` (secundaria), `ghost` (barras y menús), `link`, `destructive`. `size="lg"` (44 px) para llamadas a la acción de página; `icon` siempre con `aria-label`. En enlaces se aplica `buttonVariants()` al `<Link>`. El borde de `outline` usa `input` sin transparencia (≥3:1 con el lienzo). |
| `Badge` | `ui/badge.tsx` | Chip de estado: `neutral`, `info`, `success`, `warning`, `danger`, `outline`. Siempre con texto; nunca un punto de color solo. |
| `Input` / `NativeSelect` / `Textarea` | `ui/input.tsx` | Controles nativos de texto, selección y texto de varias líneas (los del editor de expedientes): borde `input`, anillo de foco de 2 px, `aria-invalid` pinta el borde en `destructive`. Siempre dentro de un `Field` o con `<label>`. |
| `Dialog` | `ui/dialog.tsx` | Diálogo modal de Base UI: foco atrapado y devuelto, Escape cierra, título y descripción le dan nombre. Si no cabe en la ventana (zoom del 200 %), se desplaza por dentro: sus botones siempre se alcanzan. Confirmaciones con motivo auditado y aviso de inactividad. Lleva `shadow-overlay`. |
| `DropdownMenu` | `ui/dropdown-menu.tsx` | Menús de organización y de usuario. Base UI aporta teclado completo (Enter/Espacio, flechas, Escape) y foco gestionado. Las opciones excluyentes usan `RadioGroup` con su marca. La opción con foco de teclado lleva un contorno sólido `ring` de 2 px por dentro, además del fondo `accent`, que por sí solo no llega a 3:1. |
| `Skeleton` | `ui/skeleton.tsx` | Solo dentro de un estado de carga con la forma del contenido final. |
| `Wordmark` | `components/wordmark.tsx` | El logo; ver §2. |
| `ThemeToggle` | `components/theme-toggle.tsx` | Ver §4. |
| `SkipLink` | `components/skip-link.tsx` | Primer elemento enfocable de cada página; apunta a `#main`. |
| `EmptyState` | `components/empty-state.tsx` | Ver §9. |
| `PageSkeleton` / `ContentSkeleton` | `components/page-skeleton.tsx` | Carga inicial de la app (`HydrateFallback`) y carga de una página dentro del shell. |
| `LoadError` / `RefreshFailed` | `app/load-error.tsx` | Una lectura que falla, en su sitio y con «Reintentar»; `RefreshFailed`, encima de lo que ya se ve cuando no se ha podido actualizar. |
| `PageError` / `ReadPending` | `app/org/page-error.tsx` | Una página sin datos: cargando, o por qué no hay. Bajo una página que ya tiene su `h1`, `section` (título `h2`). El 404 nombra lo que no se encontró (`resource`), sin decir si existe en otra organización. |
| `LeaveGuard` / `AskToLose` | `app/leave-guard.tsx` | Una sola guarda, en el shell: pregunta antes de cualquier navegación que pierda lo que una página declara con `useUnsaved` (`app/unsaved.ts`). `AskToLose` es la pregunta, la misma al salir, al cerrar sesión y al cerrar un diálogo con algo escrito. |
| `Form` | `components/form.tsx` | Todo formulario que envía una petición, en página o en diálogo: con `pending` bloquea sus controles y, tras la respuesta, devuelve el foco a donde estaba. |
| `PageHeader` | `components/page-header.tsx` | El `h1` y la línea descriptiva de cada página de la app, con sus acciones a la derecha. |
| `Field` / `FormMessage` | `components/field.tsx` | Etiqueta, pista y error en línea de un control (con `aria-describedby`); mensaje de formulario en `danger` (`role="alert"`), `info` o `success` (`role="status"`). |
| `StatusPage` | `components/status-page.tsx` | 404 y errores de página. |

Para añadir un componente: `pnpm dlx shadcn@4.24.1 add <nombre>` desde `apps/web`, comprobar que importa `cn` de `~/lib/utils` (la CLI puede reescribirlo mal e instalar un paquete `cn` que no es el nuestro), quitar `"use client"`, adaptar colores, radios y foco a estos tokens y registrarlo en esta tabla. Sin uso real, no se añade.

## 9. Estados

- **Carga:** esqueleto con la forma del contenido final, dentro de `role="status"` con texto oculto ("Cargando…"). Nada de spinners a pantalla completa. Si la espera supera unos segundos, se dice qué se está haciendo.
- **Vacío:** `EmptyState` con tres partes: qué falta, por qué o cuándo aparecerá y, si existe, el siguiente paso (un único botón secundario). Tono informativo, nunca de error.
- **Error de página:** `StatusPage` con código, título claro, qué hacer y una salida ("Reintentar" para errores, "Ir al inicio" para 404). Sin detalles técnicos ni identificadores internos.
- **Fallo al actualizar:** lo que ya se ha leído sigue en pantalla, con un aviso arriba (`RefreshFailed`); el de «Cargar más» va junto a su botón. El error de página es solo para lo que no se ha podido leer nunca.
- **Trabajo sin guardar:** el contenido de un expediente, las decisiones de la revisión QA y un hallazgo manual a medio escribir no se descartan sin preguntar: ni al navegar (Atrás incluido), ni al cerrar la pestaña, la sesión o el diálogo, ni con una acción que acabe con la edición. Las subidas a la biblioteca siguen al cambiar de página; salir de la app, cerrar la sesión o cambiar la contraseña las corta, y se pregunta antes; si una falla en otra página, se dice allí una sola vez y, fuera de su organización, sin nombrar el fichero. Una sesión que termina sola no pregunta: ya no se puede guardar. Quedan fuera los demás formularios y la subida de un PDF del corpus en la consola de plataforma.
- **Lo escrito, cuando ya no se puede guardar:** si al guardar resulta que el expediente ya no admite cambios (otra persona lo envió a aprobación, por ejemplo), el editor se queda en pantalla en solo lectura, con lo que se había escrito, un aviso que dice por qué y «Recargar la última revisión» o «Descartar lo escrito y ver el expediente». Igual que en la revisión QA.
- **Un diálogo que se ha quedado atrás:** un comando sobre un expediente (reabrir, retirar, reasignar) actúa solo si sigue como se veía al abrir el diálogo. Si no, el error dice que no se ha hecho nada, el botón de la acción se desactiva y el foco va a «Cerrar»; detrás, el expediente ya está releído.
- **Peticiones en curso:** el formulario que espera respuesta (`Form`) queda bloqueado entero: lo que se ve es lo que se envió; si se rechaza, el foco vuelve a donde estaba. Un diálogo que espera (`busy`) no se cierra.
- **Una acción que falta** dice por qué en su sitio; un botón desactivado, con `aria-describedby`.
- **Errores en línea** (formularios, acciones): texto `danger` junto al control afectado, con `aria-describedby`; se describe qué pasó y cómo resolverlo.
- **Estados de dominio:** `Badge` según la tabla de §3. Las decisiones humanas ("Decisión de QA: pendiente") se muestran siempre con etiqueta y valor.
- **Contenido generado por IA** (decisión 0006, AI Act art. 50): todo resultado de una evaluación empieza con una franja fija (`role="note"`, superficie y borde `info`, chip «IA») que dice «Contenido generado por IA» y que es una propuesta para revisión humana que no cierra ni libera nada. Cada hallazgo o valor del modelo lleva el chip «IA» (`neutral`) y cada hallazgo de reglas, «Regla» (`outline`). Nunca latón, "sparkles" ni otro color propio de la IA.
- **Citas:** la cita literal va bajo un filete izquierdo (`border-l-2`), entre las comillas del idioma (del catálogo), con su ancla legible (campo; documento, versión, sección y página, y si esa versión ya no es la vigente; o fuente del corpus con edición, estado y atribución) y la nota «cita textual comprobada; su pertinencia la juzga quien revisa». La referencia interna del pasaje (`P001`) no se muestra. «Ver el pasaje» (botón `ghost` con `aria-expanded`) despliega el pasaje en un pozo `muted`, con la frase en `<mark>`: superficie `warning` y subrayado `warning`, para que el resaltado no dependa solo del color. Sin posición comprobada, el pasaje se muestra sin resaltar.
- **Evidencia insuficiente:** los chips «IA» y «Evidencia insuficiente» (`neutral`) en una sola fila y, debajo, el texto, que habla del modelo («El modelo no tiene evidencia comprobada…»): un hallazgo de reglas de la misma sección se muestra aparte. Una afirmación que el modelo no apoyó con texto real no muestra su enunciado, su tipo ni su severidad; una sección sin evidencia comprobada no muestra su valor.
- **Lo que el modelo no leyó:** bajo la franja de IA, en la evaluación, en la revisión QA y en los ciclos anteriores, un bloque fijo en `warning` (`NotReadWhole`) nombra, con enlace, cada documento vinculado que entró en parte, que no entró o que tiene páginas sin texto (con sus números), y recuerda que el silencio sobre esas partes no las da por buenas. Dice lo mismo que el informe: «recibió», «texto legible» y, si la instantánea no guardó qué páginas no lo tenían, «no consta». Si los recibió todos enteros, no hay bloque.
- **Secciones con evidencia insuficiente en la revisión QA** (`InsufficientSections`): tras las propuestas, un panel con los dos chips nombra las secciones que el modelo no pudo valorar, que no proponen nada que decidir.
- **Lo que no coincide con lo registrado** (`not_verifiable`): una revisión QA cuyos datos no cuadran con sus huellas no se muestra. En su lugar, un bloque `danger` fijo dice qué pasa y qué hacer: evaluar otra vez, con enlace, o avisar a la operación de plataforma si ya está firmada. Si alguien estaba escribiendo, debajo queda «Lo que habías escrito» (`WrittenDrafts`): solo sus textos y lo que había elegido, en solo lectura y para copiar, con un botón para descartarlos; nada de los hallazgos, las decisiones ni el progreso. El diálogo de un hallazgo manual a medias sigue abierto, sin el texto del pasaje. Los informes ya generados siguen ahí y, si no se pueden leer, se dice con «Reintentar». En «Ciclos anteriores», el ciclo lleva el `Badge` `danger` «No coincide con lo registrado», sin firmas ni decisiones, y los demás ciclos y los informes ya generados siguen ahí.
- **Propuesta en conflicto:** si el modelo propone «Completo para la decisión de QA» y queda en pie un hallazgo de severidad alta, bajo el valor, que no cambia, va un aviso fijo en `warning` que lo dice (`RecommendationConflict`). No es un `alert`: forma parte del resultado. En la revisión QA va en la tarjeta de esa propuesta mientras no se haya rechazado o corregido.
- **Decisión por hallazgo** (revisión QA, E5): cada hallazgo o propuesta es una tarjeta (`rounded-lg`, borde, `card`) con el contenido de E4 arriba y, bajo un filete, la decisión siempre con etiqueta y valor («Decisión de QA: pendiente», `neutral`; «Aceptado» `success`, «Rechazado» `neutral`, «Corregido» `info`), quién y cuándo, y el comentario. Quien decide ve debajo un grupo de radios nativos («Aceptar», «Rechazar», «Corregir»), el comentario y su propio botón «Guardar decisión»: cada tarjeta se guarda sola sobre la decisión con la que empezó y, al guardarse, recibe el foco aunque el orden la mueva, y la región de estado dice «Decisión guardada. n de m decididos». Un borrador sin guardar sobrevive a que la tarjeta se pliegue, también mientras se guarda, impide firmar (con un enlace que lleva a él) y se pregunta antes de perderlo; si otra sesión decide mientras tanto, la tarjeta lo dice (`danger`) y no envía el borrador sobre la nueva decisión; si la revisión QA deja de admitir decisiones (otra evaluación la sustituye, alguien la envía), un aviso `warning` lo dice y lo escrito queda en su sitio, en solo lectura, hasta que la persona lo descarta y pasa a lo nuevo. «Siguiente pendiente» (enlace) lleva el foco al primer objetivo sin decidir. Pendientes primero y, dentro de cada grupo, de más a menos severos; las propuestas de sección, arriba. Una corrección se muestra como «Corregido a: …», conserva el original del modelo debajo, rotulado, y cambia el chip a «IA, corregido por persona»; los hallazgos de quien revisa llevan «Manual» (`outline`). Las afirmaciones degradadas se agrupan plegadas tras un botón `ghost` con `aria-expanded`, y su enunciado solo se muestra a petición. El progreso («12 de 18 decididos») va junto a la acción principal, que está desactivada y lo dice (`aria-describedby`) mientras falte algo. La pestaña empieza con la franja fija de IA de la evaluación. Todas las fechas y horas de la pestaña van en UTC explícito, como las firmas. Las decisiones anteriores de una tarjeta van bajo la vigente, plegadas («Decisiones anteriores (n)»), con el envío en que se firmaron. Una negativa por segregación dice en claro qué condición se cumple y, si el rol puede, ofrece «Reasignar». En cuanto un envío firmó una decisión de ese objetivo, cambiarla empieza con el comentario vacío, aunque el formulario estuviera abierto desde antes de firmar, y lo exige siempre, también al aceptar; retirar un hallazgo manual ya firmado pide su motivo, y uno sin firmar lo ofrece como opcional.
- **Manifestación de una firma** (21 CFR 11.50): un bloque por firma dentro del panel «Firmas» (filas separadas por filetes, sin tarjetas anidadas): la etiqueta del significado en el idioma de la interfaz («Revisado por», «Aprobado por») en peso 600, el nombre y el correo de la cuenta copiados al firmar; rol, fecha y hora en UTC explícito y en mono («2026-12-18 14:03:07 UTC») y método; el significado literal guardado, en su idioma (`lang`) y bajo un filete izquierdo como una cita, con su versión; y los SHA-256 del registro y de la firma en mono, enteros (`break-all`). Una aprobación pendiente se dice en texto («Aprobado por: pendiente»). Nada de sellos, iconos de verificación ni colores de éxito en la firma: es un registro, no un aval de Mezq.
- **Diálogo de firma**: el mismo `Dialog` para enviar y para aprobar, con scroll propio si no cabe. Arriba, el expediente, la revisión y el hash del registro (mono, abreviado, entero en `title`) en un pozo `muted`; después la etiqueta y el significado literal y la declaración, tomados del catálogo compartido (§12) en el idioma de la cuenta, sin recortar, y forman la descripción accesible del diálogo; si ese idioma no es el de la interfaz, una línea lo explica. Por último contraseña y `TotpField`. El error es uno, genérico, arriba (`role="alert"`), nunca dice cuál de los dos secretos falló y recuerda esperar al código siguiente si se acaba de usar; los campos se vacían tras cada respuesta y el foco vuelve a la contraseña. Mientras firma no se puede cerrar. Si el registro cambió, no se firma más desde ese diálogo: el foco va a «Cerrar» y hay que abrirlo otra vez.
- **Informe** (PDF de la revisión aprobada): un panel con una fila por idioma, nombrado en su idioma con el nombre de `LOCALE_NAMES` («Español», «English») y su `lang`: estado en `Badge` («Generando…» `info`, «Listo» `success`, «Error» `danger` con su texto y «Reintentar»), «Descargar» (`outline`, con el idioma en el nombre accesible) y los SHA-256 del fichero y del contenido en mono. El paso de «Generando…» a «Listo» o «Error» se anuncia; quien no puede reintentar lee quién puede; si tarda más de unos minutos se deja de consultar y se dice, con «Consultar otra vez». Se llama «Informe de revisión QA asistida por IA»: nunca «PDF firmado», ni PDF/A.
- **Histórico**: lo sustituido por una reapertura se dice en texto, no solo con color: un `Badge` `outline` «Histórico · sustituido por la revisión n + 1» al frente de un bloque con borde discontinuo, con sus firmas y sus informes, que siguen descargables. Una revisión QA que una evaluación o una revisión posterior dejó atrás se anuncia con un aviso `info` fijo y sigue en «Ciclos anteriores» con su propio `Badge` («Sustituida por una evaluación o una revisión posterior»). Las firmas de un envío devuelto siguen visibles, con su significado, en «Envíos devueltos», y «Ver lo que se firmó» despliega sus decisiones.
- **Procesos largos** (una evaluación): un bloque de progreso enfocable al que va el foco tras pedirla, y una única región `role="status"` por vista que anuncia lo pedido y cómo terminó. Los bloques que se quedan en pantalla (un resultado desconocido, un fallo, un aviso fijo) no son `alert` ni `status`.

## 10. Movimiento

- Funcional y corto: 120 ms por defecto (`--default-transition-duration`), curva `cubic-bezier(0.2, 0, 0, 1)`; menús con aparición de 100 ms.
- Nada se anima para decorar. Con `prefers-reduced-motion` las duraciones se anulan globalmente (`app.css`).

## 11. Accesibilidad

- Objetivo WCAG 2.2 AA en ambos temas: texto ≥4.5:1, contornos de control y foco ≥3:1.
- Foco visible siempre: anillo sólido de 2 px en `ring` con 2 px de separación (componentes) o `outline` equivalente (resto). Nunca `outline: none` sin sustituto: un anillo es una sombra, que el modo de alto contraste no pinta, así que lo que lo dibuja lleva `focus-visible:outline-hidden` (contorno solo en ese modo).
- Enlace "Saltar al contenido", landmarks (`header`, `nav` con nombre, `main`, `footer`) y un único `h1` por página.
- `lang` correcto en `<html>` y en los textos en otro idioma (el enlace de cambio de idioma lleva `lang` y `hrefLang`).
- Navegación activa marcada con `aria-current` y, visualmente, con peso, fondo y una barra; no solo con color.
- Todo control con nombre accesible; los botones solo-icono llevan `aria-label` y `title`.
- Objetivos táctiles: 36 px en controles de escritorio, 44 px en llamadas a la acción de página; nunca menos de 24 px.
- Menús y diálogos de Base UI: navegación por teclado y gestión del foco incluidas; no se sustituyen por `div` con `onClick`.

## 12. Idioma y tono

- Español por defecto (España, tuteo sobrio) e inglés británico (la audiencia es la UE: `organisation`, `judgement`). Los textos viven en `apps/web/src/i18n/es.ts` y `en.ts`; `en` debe tener exactamente la forma de `es` y el compilador lo comprueba. Ningún texto visible va escrito en un componente. **Excepción:** los significados de las firmas y su declaración viven en `@mezq/contracts/signatures` (decisión 0017, REV-D3), porque lo que se muestra en el diálogo de firma, lo que el servidor guarda con la firma y lo que imprime el PDF tiene que ser idéntico. Llevan versión y la misma forma en ES y EN; cambiar una palabra es una versión nueva.
- En las páginas públicas el idioma va en la URL (`/es`, `/en`); `/` redirige según `Accept-Language`. Dentro de `/app` es el idioma de la cuenta (IDN-D17): la app lo adopta al entrar y el menú de cuenta lo guarda; antes de entrar, las pantallas de acceso usan el idioma que la persona haya elegido en ese navegador (`mezq.locale`); si no ha elegido ninguno, el de donde viene (la portada en `/en`, el de su invitación) y, si no, el del navegador.
- Frases cortas, verbos concretos, sin exclamaciones ni superlativos. Se describe lo que hace el producto, no lo que promete.
- Nunca: "aprobado", "validado", "cumple" como obra de Mezq. Sí: "señala", "propone", "QA decide".
- Roles y funciones con sustantivos de función, neutros y con la misma forma en ES y EN: Administración / Administration, Auditoría (solo lectura) / Audit (read-only), Revisión QA / QA review, Aprobación QA / QA approval; la sección se llama «Registro de auditoría» / «Audit trail» para no confundirse con el rol. El operador de plataforma es «Operación de plataforma» / «Platform operations».
- Glosario: desviación / deviation; investigación / investigation; CAPA; expediente / record; hallazgo / finding; omisión / gap (el tipo de hallazgo; nunca «hueco»); contradicción / contradiction; evidencia ausente / missing evidence; evidencia / evidence; cita / citation; decisión de QA / QA decision; asistido por IA / AI-assisted (todo contenido generado por IA se marca así; la franja del resultado de una evaluación dice «Contenido generado por IA» / «AI-generated content», como exige el art. 50 del AI Act); quien revisa / the reviewer (en español, «quien revisa», no «el revisor»).
- La portada actual es provisional (E0) y dice que Mezq es un prototipo sin desplegar y sin validar. No puede hablar de clientes, de un piloto en marcha ni de cumplimiento. Las páginas legales llegan en E6.

## 13. Dónde vive cada cosa

- Tokens (color, tipografía, radios, sombra, movimiento): `apps/web/src/styles/tokens.css`.
- Fuentes: `apps/web/src/styles/fonts.css` y `fonts/` (con `OFL.txt` y `SOURCE.txt`).
- Estilos base y utilidades propias (`.eyebrow`): `apps/web/src/styles/app.css`.
- Componentes: `apps/web/src/components` (`ui/` para los de shadcn).
- Textos: `apps/web/src/i18n`.
- Marca: `apps/web/public/brand`.
