---
status: accepted
date: 2026-12-18
decision-makers: [Propietario, orquestador]
revisit-if: el piloto confirma un plazo de investigación distinto de 30 días; aparece otro tipo de expediente (reclamaciones, control de cambios); una organización necesita reglas propias (constructor de reglas, fuera de V1).
---
# 0015. E3: expedientes de desviación y reglas deterministas

## Context and problem statement
E3 crea el expediente de desviación que E4 evalúa y E5 revisa y firma. El expediente reúne campos estructurados, los documentos de la biblioteca con su papel en el caso y unas reglas de preparación que dicen si está listo para evaluar (SC-10). Esas reglas deben ser repetibles, auditables y citables en el informe, y el expediente tiene que conservar cada versión enviada para que una evaluación y una firma apunten a un contenido que no cambia.

## Considered options
* Un único expediente de desviación con secciones de investigación y CAPA, revisiones inmutables y reglas en código TypeScript versionado.
* Registros separados para desviación, investigación y CAPA, cada uno con su ciclo.
* Reglas configurables por organización guardadas en la base (constructor de reglas).
* Reglas escritas en SQL dentro de la base.

## Decision outcome
Elegida la primera. Un expediente con secciones cubre lo que revisa el piloto (la desviación ya redactada, su investigación y la CAPA propuesta) sin tres ciclos de vida que sincronizar. Las reglas en TypeScript puro se prueban por tabla, no dependen de la base ni del reloj del sistema, y su versión y su hash viajan con cada ejecución. El constructor de reglas está fuera del alcance de V1 (PRD) y las reglas en SQL repartirían la lógica en dos sitios.

### Decisiones del propietario (2026-12-18)
- **Biblioteca de SOP.** Cada documento lleva un tipo, `sop` u `other`. La evaluación de E4 busca en todas las SOP vigentes de la organización (la última versión indexada de cada documento `sop`) además de en los documentos del expediente. El expediente puede señalar SOP concretas, pero no está obligado. Las reglas sobre SOP miran solo las vinculadas al expediente.
- **Plazo de investigación.** Aviso no bloqueante cuando la investigación pasa de 30 días desde la detección. Es un parámetro del ruleset, no de la organización, y se ajustará cuando el piloto confirme su plazo.

### Decisiones del orquestador (2026-12-18)
- Un único expediente de desviación con secciones para la investigación y la CAPA.
- El responsable de una acción CAPA se guarda como función, nunca como nombre. La seudonimización se aplica en E4; `cases` guarda el original.
- Cada guardado inserta una revisión inmutable. No hay guardado automático.

### Core `cases` (nivel 6, decisión 0012)
- Dueño de los expedientes, sus revisiones, los documentos vinculados a cada revisión y la ejecución de reglas de cada envío. Usa `documents` (versiones vinculadas, SOP vigentes) y `organizations` (roles de los miembros) por sus canales, y publica para E4 y E5 una instantánea inmutable y con hash de una revisión. El detalle está en [cases.md](cases.md) (`CAS-D*`).
- Contratos en `@mezq/contracts/cases`: el contenido v1, los roles de documento, los estados, quién lee y escribe, y la salida de las reglas.
- Reglas en `apps/server/src/cores/cases/rules`, con `RULESET_VERSION` y el SHA-256 de su forma canónica (RFC 8785).

### Consequences
* Good: la misma entrada da siempre el mismo resultado, con el ruleset y el hash de la entrada guardados en cada envío; el informe puede citar qué reglas se aplicaron.
* Good: los resultados de las reglas no llevan contenido del cliente (solo identificadores, fechas y códigos), así que pueden ir a la auditoría, a los logs de error y al modelo de E4 sin filtrar nada.
* Bad: cambiar una regla exige una versión nueva del ruleset y un despliegue; las organizaciones no pueden ajustar las reglas en V1.
* Bad: las fechas del expediente son días de calendario sin zona horaria; la comparación con el envío tolera hasta un día (CAS-D7).