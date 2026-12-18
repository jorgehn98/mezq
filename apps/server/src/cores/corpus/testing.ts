import { textPdf } from '../knowledge/testing/documents.ts';

// Synthetic regulatory-like PDFs for the corpus tests: the structure of each kind of source (a
// EudraLex chapter's numbered paragraphs, an ICH guideline's decimal sections, a directive's
// articles), with text written for the tests. None quotes a real source.

const running = (title: string, n: number, of: number) => ({ header: title, footer: `Page ${n} of ${of}` });

/** A chapter numbered like EudraLex Volume 4: a chapter title, an unnumbered principle, numbered paragraphs. */
export const chapterPdf = () =>
  textPdf([
    {
      ...running('Synthetic GMP guide for tests - Chapter 1', 1, 3),
      lines: [
        'Chapter 1 Quality System',
        'Principle',
        'The holder of a manufacturing authorisation keeps a quality system so that medicinal products',
        'are fit for their intended use and do not place patients at risk.',
        '',
        '1.1 Quality management covers every matter that influences the quality of a product,',
        'individually or together, from development to distribution.',
      ],
    },
    {
      ...running('Synthetic GMP guide for tests - Chapter 1', 2, 3),
      lines: [
        '1.2 The quality system is documented and its effectiveness is monitored by management.',
        '',
        '1.4 The quality system appropriate for manufacture should ensure that:',
        '(xiv) An appropriate level of root cause analysis is applied during the investigation of',
        'deviations, suspected product defects and other problems, and corrective actions follow.',
      ],
    },
    {
      ...running('Synthetic GMP guide for tests - Chapter 1', 3, 3),
      lines: ['1.5 Senior management has the ultimate responsibility for an effective quality system.', '', '1.6 Periodic management review of the quality system is carried out.'],
    },
  ]);

/** A guideline numbered like ICH: decimal sections with short titles. */
export const guidelinePdf = () =>
  textPdf([
    {
      ...running('Synthetic quality risk guideline for tests', 1, 3),
      lines: ['4 Risk Management Process', '4.1 Responsibilities', 'Decision makers take responsibility for coordinating risk management across functions.', '4.2 Initiating the Process', 'The problem and its assumptions are defined before the assessment starts.'],
    },
    {
      ...running('Synthetic quality risk guideline for tests', 2, 3),
      lines: ['4.3 Risk Assessment', 'Risk assessment consists of the identification of hazards and the analysis and evaluation', 'of the risks associated with exposure to those hazards.'],
    },
    {
      ...running('Synthetic quality risk guideline for tests', 3, 3),
      lines: ['4.4 Risk Control', 'Risk control includes decision making to reduce or accept risks.'],
    },
  ]);

/** A directive laid out like EUR-Lex: chapters and articles. */
export const directivePdf = () =>
  textPdf([
    {
      ...running('Synthetic directive for tests', 1, 3),
      lines: ['CHAPTER IV', 'Article 50', 'Holders of a manufacturing authorisation have at their disposal a qualified person.'],
    },
    {
      ...running('Synthetic directive for tests', 2, 3),
      lines: ['Article 51', 'The qualified person ensures that each batch of medicinal products has been manufactured', 'and checked in compliance with the laws in force and the marketing authorisation.'],
    },
    {
      ...running('Synthetic directive for tests', 3, 3),
      lines: ['Article 52', 'Member States ensure that the duties of qualified persons are fulfilled.'],
    },
  ]);