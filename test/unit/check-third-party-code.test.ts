import { mkdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  APPROVED_THIRD_PARTY,
  type ApprovedThirdParty,
  approvalTextProblem,
  licenceWords,
  mentionsProblem,
  creditsPath,
  isHttpsUrl,
  findMarkers,
  isScanned,
  main,
  type MainDeps,
  PERMISSIVE_LICENCES,
  productionDeps,
  readTextFile,
  repositoryRoot,
  scanThirdPartyCode,
  THIRD_PARTY_MARKERS,
  trackedFiles,
} from '../../scripts/check-third-party-code.ts';
import { PUBLISHED_PACKAGES } from '../../scripts/release-packages.ts';

const PACKAGES = ['packages/common', 'packages/cli'];

/** Builds main's dependencies over an in-memory file map. */
function depsFor(
  files: Record<string, string | null>,
  approved: readonly ApprovedThirdParty[] = [],
  notices: string | null = '- `packages/common/src/a.ts` from https://example.com (MIT)\n',
): MainDeps & { readonly out: string[]; readonly err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    listFiles: () => Promise.resolve(Object.keys(files)),
    readText: (path) => Promise.resolve(files[path] ?? null),
    packages: PACKAGES,
    approved,
    readNotices: () => Promise.resolve(notices),
    log: (line) => out.push(line),
    error: (line) => err.push(line),
    out,
    err,
  };
}

describe('third-party code markers', () => {
  // Each row is a header line copied code commonly arrives with, and the
  // marker name the gate must report for it.
  const caught: readonly (readonly [string, string])[] = [
    ['// Copyright (c) 2019 Example Authors', 'copyright notice'],
    ['/* Copyright 2020 Example Inc. */', 'copyright notice'],
    [' * copyright © 2018 someone', 'copyright notice'],
    [' * (c) 2017 Jane Doe', 'copyright notice'],
    ['// SPDX-License-Identifier: MIT', 'SPDX licence tag'],
    ['/** @license Apache-2.0 */', 'licence comment tag'],
    [' * Licensed under the Apache License, Version 2.0', 'licence grant'],
    ['Permission is hereby granted, free of charge, to any person', 'licence grant'],
    ['Redistribution and use in source and binary forms, with or without', 'licence grant'],
    ['All rights reserved.', 'reserved rights'],
    [' * under the terms of the GNU General Public License as published', 'non-permissive licence'],
    ['GNU Affero General Public License', 'non-permissive licence'],
    ['GNU Lesser General Public License', 'non-permissive licence'],
    ['GNU Library General Public License', 'non-permissive licence'],
    ['// License: GPL-2.0-or-later', 'non-permissive licence'],
    ['Distributed under the MPL 2.0', 'non-permissive licence'],
    ['// License: GPLv3', 'non-permissive licence'],
    ['// License: GPLV3', 'non-permissive licence'],
    ['// EPL-2.0', 'non-permissive licence'],
    ['// SPDX-FileCopyrightText: 2024 Example Authors', 'copyright notice'],
    ['// SPDX-SnippetCopyrightText: Example Authors', 'copyright notice'],
    ['This file is EPL 2.0 only', 'non-permissive licence'],
    ['// Copyright Example Inc.', 'copyright notice'],
    [' * Copyright The Example Authors', 'copyright notice'],
    ['# Copyright Example Inc.', 'copyright notice'],
    ['<!-- Copyright Example -->', 'copyright notice'],
    ['/*! Copyright Example Inc. */', 'copyright notice'],
    [' * @copyright Example Inc.', 'copyright notice'],
    ['Copyright: Example Inc.', 'copyright notice'],
    ['Portions Copyright Example Inc.', 'copyright notice'],
    [' * Copyright of Example Inc.', 'copyright notice'],
    ['COPYRIGHT EXAMPLE INC.', 'copyright notice'],
    ['// © Example Inc.', 'copyright notice'],
    ['/*! @license BUSL-1.1 */', 'licence comment tag'],
    ['Business Source License 1.1', 'non-permissive licence'],
    ['Gnu General Public License', 'non-permissive licence'],
    ['GNU General Public license, version 2', 'non-permissive licence'],
    ['European Union Public License', 'non-permissive licence'],
    [' * Permission to use, copy, modify, and distribute this software', 'licence grant'],
    [
      ' * This program is made available under the Eclipse Public License 2.0',
      'non-permissive licence',
    ],
    ['Common Development and Distribution License', 'non-permissive licence'],
    ['European Union Public Licence', 'non-permissive licence'],
    ['Creative Commons Attribution-ShareAlike 4.0', 'non-permissive licence'],
    ['Server Side Public License', 'non-permissive licence'],
    ['Open Software License 3.0', 'non-permissive licence'],
    [
      ' * subject to the terms of the Mozilla Public License, v. 2.0. If a copy',
      'non-permissive licence',
    ],
    [
      ' * Permission to use, copy, modify, and/or distribute this software for any',
      'licence grant',
    ],
    ['/*! jQuery v3.6.0 | (c) OpenJS Foundation and other contributors */', 'copyright notice'],
  ];

  it.each(caught)('reports %j as a %s', (line, marker) => {
    expect(findMarkers('packages/common/src/a.ts', `const a = 1;\n${line}\n`)).toEqual([
      { path: 'packages/common/src/a.ts', line: 2, marker, text: line.trim() },
    ]);
  });

  // Ordinary source that mentions the words without carrying a notice.
  const passed = [
    "const license = 'MIT';",
    '/** The copyright holder named in a generated LICENSE. */',
    'export const LICENSES = ["MIT", "Apache-2.0"];',
    'readonly copyrightYear: number;',
    'const reserved = ["all", "rights"];',
    'if (rights.reserved) return;',
    'licensedUnder(theTerms);',
    // Licence names count only as written or in capitals, never as prose.
    '// We prefer any open software license here',
    'The data is licensed.',
    'Under the hood it is fast.',
    // A short licence id counts only in capitals.
    '// uses gpl-ish ideas',
    // Lowercase copyright prose is not a notice.
    ' * copyright holder is X',
    ' * copyright header intact',
    'the epl flag',
  ];

  it.each(passed)('passes %j', (line) => {
    expect(findMarkers('packages/common/src/a.ts', line)).toEqual([]);
  });

  // A phrase never matches across a sentence end or a blank line.
  it.each([
    'The data is licensed.\nUnder the hood',
    '## Licensed\n\nUnder the hood',
    'All rights! Reserved',
  ])('does not join %j into a phrase', (text) => {
    expect(findMarkers('README.md', text)).toEqual([]);
  });

  // Lines of every kind join, so a header in a string, a glob-bearing comment
  // or an extensionless notice file is still found.
  it.each([
    [
      'packages/common/src/a.ts',
      'const s = `you can redistribute it under the terms of the GNU Lesser\nGeneral Public License`;',
    ],
    ['packages/common/NOTICE', 'Licensed\nunder the Apache License'],
    [
      'packages/common/src/a.ts',
      '// Files in lib/**/*.js are licensed\n// under the Apache License',
    ],
  ])('finds a wrapped phrase in %s: %j', (path, text) => {
    expect(findMarkers(path, text).map((f) => f.line)).toEqual([1]);
  });

  it('joins the plain lines of a prose paragraph', () => {
    expect(
      findMarkers('README.md', 'Licensed\nunder the Apache License').map((f) => f.line),
    ).toEqual([1]);
  });

  // Real headers wrap their licence phrase across lines and comment styles;
  // each fixture here has no copyright line, so only the word-sequence pass
  // can find it.
  it.each([
    [
      'an MPL header split after "Public"',
      '/* This Source Code Form is subject to the terms of the Mozilla Public\n * License, v. 2.0. If a copy was not distributed with this file,\n */\nexport {};\n',
      1,
      'non-permissive licence',
    ],
    [
      'an LGPL header split inside the licence name',
      'export {};\n// free software; you can redistribute it under the terms of the GNU Lesser\n// General Public License as published by the Free Software Foundation\n',
      2,
      'non-permissive licence',
    ],
    [
      'a BSD grant split across # comments',
      'x = 1\n# Redistribution and use in source and\n#   binary forms, with or without modification\n',
      2,
      'licence grant',
    ],
    [
      'an MIT grant split inside an HTML comment',
      '<!-- Permission is hereby granted,\n     free of charge, to any person -->\n',
      1,
      'licence grant',
    ],
    [
      'an MIT grant wrapped in a Markdown blockquote',
      'Notes\n> Permission is hereby granted,\n> free of charge, to any person\n',
      2,
      'licence grant',
    ],
    [
      'a BSD grant behind -- comments with Windows line endings',
      'x\r\n-- Redistribution and use in source and\r\n-- binary forms\r\n',
      2,
      'licence grant',
    ],
    [
      'a licence name in capitals',
      'x\n/* MOZILLA PUBLIC LICENSE v2 */\n',
      2,
      'non-permissive licence',
    ],
  ])('finds %s', (_label, text, line, marker) => {
    expect(findMarkers('a.ts', text).map((f) => [f.line, f.marker])).toEqual([[line, marker]]);
  });

  it('reports a line once when both passes find it', () => {
    expect(findMarkers('a.ts', '// Licensed under the Apache License\n')).toHaveLength(1);
  });

  it('maps every word offset back to its line', () => {
    const words = licenceWords(['// one', ' * two', '', 'three, four.']);
    expect(words.text).toBe('one two . three four . ');
    expect([0, 3, 4, 8, 10, 16].map(words.lineOf)).toEqual([0, 0, 1, 2, 3, 3]);
  });

  it('names every marker it declares', () => {
    expect(new Set(THIRD_PARTY_MARKERS.map((marker) => marker.name))).toEqual(
      new Set(caught.map(([, marker]) => marker)),
    );
  });
});

describe('scan scope', () => {
  it.each([
    ['packages/common/src/index.ts', true],
    ['packages/cli/src/templates/readme.ts', true],
    ['packages/common/README.md', true],
    ['packages/common/LICENSE', false],
    ['packages/common/test/unit/a.test.ts', false],
    ['packages/cli/src/test/fixture.ts', true],
    ['packages/cli/test/e2e/a.test.ts', false],
    ['packages/common-extra/src/a.ts', false],
    ['scripts/a.ts', false],
    ['packages/unpublished/src/a.ts', false],
  ] as const)('%s scanned: %s', (path, scanned) => {
    expect(isScanned(path, PACKAGES)).toBe(scanned);
  });
});

describe('scanThirdPartyCode', () => {
  it('reports unapproved markers and skips binary and out-of-scope files', async () => {
    const result = await scanThirdPartyCode(
      depsFor({
        'packages/common/src/a.ts': '// Copyright (c) 2020 Other\nexport {};\n',
        'packages/common/src/b.ts': 'export const b = 1;\n',
        'packages/common/assets/logo.png': null,
        'packages/common/test/c.test.ts': '// Copyright (c) 2020 Other\n',
        'scripts/d.ts': '// Copyright (c) 2020 Other\n',
      }),
    );
    expect(result.scanned).toBe(3);
    expect(result.invalidApprovals).toEqual([]);
    expect(result.findings).toEqual([
      {
        path: 'packages/common/src/a.ts',
        line: 1,
        marker: 'copyright notice',
        text: '// Copyright (c) 2020 Other',
      },
    ]);
  });

  it('accepts an approved file that keeps its notice and tag', async () => {
    const result = await scanThirdPartyCode(
      depsFor(
        {
          'packages/common/src/a.ts':
            '// Copyright (c) 2020 Other\n// SPDX-License-Identifier: MIT\n',
        },
        [
          {
            path: 'packages/common/src/a.ts',
            source: 'https://example.com/other/a.ts',
            licence: 'MIT',
          },
        ],
      ),
    );
    expect(result.findings).toEqual([]);
    expect(result.invalidApprovals).toEqual([]);
  });

  it('accepts a copyleft name in an approved file only when the approval mentions it', async () => {
    const text =
      '// SPDX-License-Identifier: MIT\n// Unlike the GNU General Public License, this is MIT.\n';
    const entry = {
      path: 'packages/common/src/a.ts',
      source: 'https://example.com/a.ts',
      licence: 'MIT',
    };
    const refused = await scanThirdPartyCode(
      depsFor({ 'packages/common/src/a.ts': text }, [entry]),
    );
    expect(refused.invalidApprovals).toEqual([
      "packages/common/src/a.ts: line 2 names the GNU General Public License; list it in the approval's mentions if the file only refers to it, or do not approve the file",
    ]);
    const accepted = await scanThirdPartyCode(
      depsFor({ 'packages/common/src/a.ts': text }, [
        { ...entry, mentions: ['GNU General Public License'] },
      ]),
    );
    expect(accepted.invalidApprovals).toEqual([]);
  });

  it('refuses a GPL-headed file that only added an MIT tag', async () => {
    const result = await scanThirdPartyCode(
      depsFor(
        {
          'packages/common/src/a.ts':
            '// SPDX-License-Identifier: MIT\n// This program is free software under the terms of the GNU\n// General Public License as published by the Free Software Foundation\n',
        },
        [{ path: 'packages/common/src/a.ts', source: 'https://example.com/a.ts', licence: 'MIT' }],
      ),
    );
    expect(result.invalidApprovals).toHaveLength(1);
    expect(result.invalidApprovals[0]).toContain('line 2 names the GNU General Public License');
  });

  it('refuses a short copyleft id in an approved file', () => {
    expect(
      mentionsProblem(
        { path: 'a.ts', source: 'https://x', licence: 'MIT' },
        '// SPDX-License-Identifier: MIT\n// License: GPL-2.0-or-later\n',
      ),
    ).toBe(
      "line 2 names the GPL; list it in the approval's mentions if the file only refers to it, or do not approve the file",
    );
  });

  // Every @license value other than the approved or a permissive licence
  // needs a mention, whatever its shape.
  it.each([
    'Elastic-2.0',
    'CC-BY-NC-4.0 (see LICENSE)',
    'PolyForm-Noncommercial-1.0.0, https://example.com',
    ': CC-BY-NC-4.0',
    'MIT AND CC-BY-NC-4.0',
    'Ms-RL',
    'WTFPL',
    'UNLICENSED',
    'Elastic License 2.0',
    'React v17.0.2',
  ])('refuses an approved file whose @license comment says %j', (value) => {
    const entry = { path: 'a.ts', source: 'https://x', licence: 'MIT' };
    const text = `// SPDX-License-Identifier: MIT\n/*! @license ${value} */\n`;
    expect(mentionsProblem(entry, text)).toBe(
      `a @license comment says ${value}; list it in the approval's mentions if the file only refers to it, or do not approve the file`,
    );
    expect(mentionsProblem({ ...entry, mentions: [value] }, text)).toBeNull();
  });

  it('keeps a closer followed by more text in a @license value', () => {
    expect(
      mentionsProblem(
        { path: 'a.ts', source: 'https://x', licence: 'MIT' },
        '// SPDX-License-Identifier: MIT\n* @license MIT */ AND CC-BY-NC-4.0\n',
      ),
    ).toContain(
      'the @license tag "MIT */ AND CC-BY-NC-4.0" shares its line with text after the comment',
    );
  });

  it('reads a @license value that ends a multi-line comment', () => {
    expect(
      mentionsProblem(
        { path: 'a.ts', source: 'https://x', licence: 'MIT' },
        '// SPDX-License-Identifier: MIT\n/**\n * @license CC-BY-NC-4.0 */\n',
      ),
    ).toContain('a @license comment says CC-BY-NC-4.0;');
  });

  it.each([
    ['the approved licence', '/*! @license MIT */'],
    ['the approved licence ending a JSDoc block', '/**\n * @license MIT */'],
    ['a permissive id', '/*! @license Apache-2.0 */'],
    ['an empty tag', '/**\n * @license\n * Lodash\n */'],
  ])('accepts a @license comment with %s', (_label, comment) => {
    expect(
      mentionsProblem(
        { path: 'a.ts', source: 'https://x', licence: 'MIT' },
        `// SPDX-License-Identifier: MIT\n${comment}\n`,
      ),
    ).toBeNull();
  });

  it('refuses a mention the file no longer contains', () => {
    expect(
      mentionsProblem(
        { path: 'a.ts', source: 'https://x', licence: 'MIT', mentions: ['Mozilla Public License'] },
        '// SPDX-License-Identifier: MIT\n',
      ),
    ).toBe('the approval mentions Mozilla Public License, which the file does not name; remove it');
  });

  // Copyleft, share-alike, source-available, compound and non-SPDX spellings:
  // every licence outside the permissive list is refused by exact match.
  it.each([
    'GPL-3.0-only',
    'AGPL-3.0-or-later',
    'LGPL-2.1-only',
    'MPL-2.0',
    'EPL-2.0',
    'CC-BY-SA-4.0',
    'SSPL-1.0',
    'MIT AND GPL-3.0-only',
    'GPLv3',
    'mit',
  ])('refuses to approve %s code', async (licence) => {
    const result = await scanThirdPartyCode(
      depsFor({ 'packages/common/src/a.ts': '// Copyright (c) 2020 Other\n' }, [
        { path: 'packages/common/src/a.ts', source: 'https://example.com/a.ts', licence },
      ]),
    );
    expect(result.invalidApprovals).toEqual([
      `packages/common/src/a.ts: ${licence} is not one of the permissive licences an MIT package ` +
        `can carry (${PERMISSIVE_LICENCES.join(', ')})`,
    ]);
  });

  it.each([
    [
      '// SPDX-License-Identifier: GPL-3.0-only\n',
      "the file's SPDX tag says GPL-3.0-only, but the approval says MIT",
    ],
    [
      '/* SPDX-License-Identifier: Apache-2.0 */\n',
      "the file's SPDX tag says Apache-2.0, but the approval says MIT",
    ],
    [
      '// Copyright (c) 2020 Other\n// Released under the GPLv3\n',
      'the file has no SPDX-License-Identifier tag; add one naming MIT',
    ],
    [
      '// SPDX-License-Identifier: MIT AND GPL-3.0-only\n',
      "the file's SPDX tag says MIT AND GPL-3.0-only, but the approval says MIT",
    ],
    [
      '// SPDX-License-Identifier: MIT AND (GPL-3.0-only OR Apache-2.0)\n',
      "the file's SPDX tag says MIT AND (GPL-3.0-only OR Apache-2.0), but the approval says MIT",
    ],
    [
      '// SPDX-License-Identifier: MIT, GPL-2.0\n',
      "the file's SPDX tag says MIT, GPL-2.0, but the approval says MIT",
    ],
    [
      '// SPDX-License-Identifier: MIT/GPL-2.0\n',
      "the file's SPDX tag says MIT/GPL-2.0, but the approval says MIT",
    ],
    [
      '// SPDX-License-Identifier: MIT_GPL\n',
      "the file's SPDX tag says MIT_GPL, but the approval says MIT",
    ],
    [
      '// SPDX-License-Identifier: MIT\n/*! @license GPL-3.0-or-later */\n',
      "line 2 names the GPL; list it in the approval's mentions if the file only refers to it, or do not approve the file",
    ],
    [
      '/* SPDX-License-Identifier: MIT */ /*! @license BUSL-1.1 */\n',
      'the SPDX tag "MIT */ /*! @license BUSL-1.1" shares its line with text after the comment; put the tag on a line of its own, ending the line or its comment',
    ],
    [
      '// SPDX-License-Identifier\u00a0: GPL-3.0-only\n',
      "the file's SPDX tag says GPL-3.0-only, but the approval says MIT",
    ],
    [
      '/* SPDX-License-Identifier: MIT */ /* SPDX-License-Identifier: CC-BY-NC-4.0 */\n',
      'the SPDX tag "MIT */ /*" shares its line with text after the comment; put the tag on a line of its own, ending the line or its comment',
    ],
    // The gate does not model comments: only a closer that ends the value is
    // dropped, so a tag that shares its line with code or text is refused.
    [
      'const n = a\n  * b // SPDX-License-Identifier: MIT */ AND CC-BY-NC-4.0\n',
      'the SPDX tag "MIT */ AND CC-BY-NC-4.0" shares its line with text after the comment; put the tag on a line of its own, ending the line or its comment',
    ],
    [
      '* SPDX-License-Identifier: MIT */ AND CC-BY-NC-4.0\n',
      'the SPDX tag "MIT */ AND CC-BY-NC-4.0" shares its line with text after the comment; put the tag on a line of its own, ending the line or its comment',
    ],
    [
      'const s = "/*"; // SPDX-License-Identifier: MIT */ AND CC-BY-NC-4.0\n',
      'the SPDX tag "MIT */ AND CC-BY-NC-4.0" shares its line with text after the comment; put the tag on a line of its own, ending the line or its comment',
    ],
    [
      '<!-- SPDX-License-Identifier: MIT --> trailing\n',
      'the SPDX tag "MIT --> trailing" shares its line with text after the comment; put the tag on a line of its own, ending the line or its comment',
    ],
    [
      '/* SPDX-License-Identifier: MIT */ export {};\n',
      'the SPDX tag "MIT */ export {};" shares its line with text after the comment; put the tag on a line of its own, ending the line or its comment',
    ],
    [
      '/* x */ // SPDX-License-Identifier: MIT */ AND CC-BY-NC-4.0\n',
      'the SPDX tag "MIT */ AND CC-BY-NC-4.0" shares its line with text after the comment; put the tag on a line of its own, ending the line or its comment',
    ],
    [
      '// SPDX-License-Identifier: MIT --> GPL-3.0-only\n',
      'the SPDX tag "MIT --> GPL-3.0-only" shares its line with text after the comment; put the tag on a line of its own, ending the line or its comment',
    ],
    [
      '// SPDX-License-Identifier: MIT\n// SPDX-License-Identifier: BUSL-1.1\n',
      "the file's SPDX tag says BUSL-1.1, but the approval says MIT",
    ],
    [
      '// Copyright (c) 2020 Other\r\n// SPDX-License-Identifier: GPL-3.0-only\r\n',
      "the file's SPDX tag says GPL-3.0-only, but the approval says MIT",
    ],
  ])('refuses an MIT approval for a file whose text says otherwise: %j', async (text, problem) => {
    const result = await scanThirdPartyCode(
      depsFor({ 'packages/common/src/a.ts': text }, [
        { path: 'packages/common/src/a.ts', source: 'https://example.com/a.ts', licence: 'MIT' },
      ]),
    );
    expect(result.invalidApprovals).toEqual([`packages/common/src/a.ts: ${problem}`]);
  });

  it('accepts an approved file whose SPDX tag matches the approval', () => {
    const entry = { path: 'a.ts', source: 'https://example.com/a.ts', licence: 'MIT' };
    for (const text of [
      '<!-- SPDX-License-Identifier: MIT -->\n',
      '// SPDX-License-Identifier: MIT\r\n',
      '/* SPDX-License-Identifier: MIT */\n',
      '/*\n   SPDX-License-Identifier: MIT */\n',
      '<!--\nSPDX-License-Identifier: MIT -->\n',
      '/** SPDX-License-Identifier: MIT **/\n',
      'export {}; /* SPDX-License-Identifier: MIT */\n',
    ]) {
      expect(approvalTextProblem(entry, text)).toBeNull();
    }
    // A @license comment marks a notice to keep; its value is not compared.
    expect(
      approvalTextProblem(
        { ...entry, licence: 'BSD-3-Clause' },
        '/**\n * @license\n * Copyright 2017 Google LLC\n * SPDX-License-Identifier: BSD-3-Clause\n */\n',
      ),
    ).toBeNull();
  });

  it.each([
    ['- `packages/common/src/a.ts` from https://example.com (MIT)', true],
    ['- `packages/common/src/a.ts`', true],
    ['# Notices\n\n- `packages/common/src/a.ts` (MIT)\n', true],
    ['- `packages/common/src/a.ts`, from example (MIT)', false],
    ['- packages/common/src/a.ts (MIT)', false],
    ['| `packages/common/src/a.ts` | MIT |', false],
    ['Adapted in `packages/common/src/a.ts`.', false],
    ['  - `packages/common/src/a.ts` (MIT)', false],
    ['- `packages/common/src/a.tsx` (MIT)', false],
    ['- `packages/common/src/a.ts~` (MIT)', false],
    ['- `packages/common/src/a.ts_old` (MIT)', false],
    ['- `my_packages/common/src/a.ts` (MIT)', false],
    ['- ``packages/common/src/a.ts`` (MIT)', false],
    ['[x]: https://e.com "`packages/common/src/a.ts`"', false],
    ['<div hidden>`packages/common/src/a.ts`</div>', false],
    ['<!-- old -->\n- `packages/common/src/a.ts`', false],
    ['<div hidden>\n\n- `packages/common/src/a.ts`\n\n</div>', false],
    ['x <span hidden>\n\n- `packages/common/src/a.ts`', false],
    ['- `packages/common/src/a.ts`\tMIT', true],
    ['\uFEFF- `packages/common/src/a.ts`', true],
    ['- `packages/common/src/a.ts`: MIT', false],
    ['Comments use `<!--`.\n- `packages/common/src/a.ts`', false],
  ])('credits only a - `<path>` line in %j: %s', (notices, credited) => {
    expect(creditsPath(notices, 'packages/common/src/a.ts')).toBe(credited);
  });

  it.each([
    ['<!-- draft -->\n'],
    ['Credits are below. <details>\n\n'],
    ['See <https://example.com>.\n'],
  ])('refuses a notices file holding < once, by name, in %j', async (prefix) => {
    const credits = '- `packages/common/src/a.ts`\n- `packages/common/src/b.ts`\n';
    const file = '// Copyright (c) 2020 Other\n// SPDX-License-Identifier: MIT\n';
    const result = await scanThirdPartyCode(
      depsFor(
        { 'packages/common/src/a.ts': file, 'packages/common/src/b.ts': file },
        [
          { path: 'packages/common/src/a.ts', source: 'https://example.com/a.ts', licence: 'MIT' },
          { path: 'packages/common/src/b.ts', source: 'https://example.com/b.ts', licence: 'MIT' },
        ],
        prefix + credits,
      ),
    );
    expect(result.invalidApprovals).toEqual([
      'THIRD_PARTY_NOTICES.md contains <, which could start HTML that hides a credit; ' +
        'remove it, and write links as [text](url)',
    ]);
  });

  it.each([
    ['https://example.com/a.ts', true],
    ['https://', false],
    ['https:// x', false],
    ['https:///path', false],
    ['http://example.com/a.ts', false],
    ['not a url', false],
  ])('accepts %j as an https source: %s', (source, accepted) => {
    expect(isHttpsUrl(source)).toBe(accepted);
  });

  it.each([
    ['no notices file', null],
    ['a notices file that does not name it', '- packages/common/src/other.ts (MIT)\n'],
  ])('refuses an approval with %s', async (_label, notices) => {
    const result = await scanThirdPartyCode(
      depsFor(
        {
          'packages/common/src/a.ts':
            '// Copyright (c) 2020 Other\n// SPDX-License-Identifier: MIT\n',
        },
        [{ path: 'packages/common/src/a.ts', source: 'https://example.com/a.ts', licence: 'MIT' }],
        notices,
      ),
    );
    expect(result.invalidApprovals).toEqual([
      'packages/common/src/a.ts: approved, but THIRD_PARTY_NOTICES.md does not credit it; ' +
        'add a line that is - `<path>`, alone or followed by whitespace and more text',
    ]);
  });

  it('refuses an approval without an https source', async () => {
    const result = await scanThirdPartyCode(
      depsFor({ 'packages/common/src/a.ts': '// Copyright (c) 2020 Other\n' }, [
        { path: 'packages/common/src/a.ts', source: 'somewhere', licence: 'MIT' },
      ]),
    );
    expect(result.invalidApprovals).toEqual([
      'packages/common/src/a.ts: the source must be an https URL',
    ]);
  });

  it('refuses an https source with no host', async () => {
    const result = await scanThirdPartyCode(
      depsFor({ 'packages/common/src/a.ts': '// Copyright (c) 2020 Other\n' }, [
        { path: 'packages/common/src/a.ts', source: 'https:///path', licence: 'MIT' },
      ]),
    );
    expect(result.invalidApprovals).toEqual([
      'packages/common/src/a.ts: the source must be an https URL',
    ]);
  });

  it('refuses a stale approval whose file no longer carries a notice', async () => {
    const result = await scanThirdPartyCode(
      depsFor({ 'packages/common/src/a.ts': 'export {};\n' }, [
        { path: 'packages/common/src/a.ts', source: 'https://example.com/a.ts', licence: 'MIT' },
      ]),
    );
    expect(result.invalidApprovals).toEqual([
      'packages/common/src/a.ts: approved, but the file is not scanned or no longer carries a notice; remove the entry',
    ]);
  });
});

describe('main', () => {
  it('exits 0 and says what it scanned when clean', async () => {
    const deps = depsFor({ 'packages/common/src/a.ts': 'export {};\n' });
    expect(await main(deps)).toBe(0);
    expect(deps.out).toEqual([
      'third-party code check passed: 1 published file(s) scanned, 0 approved third-party file(s).',
    ]);
    expect(deps.err).toEqual([]);
  });

  it('exits 1 with each finding and the way out', async () => {
    const deps = depsFor({ 'packages/common/src/a.ts': 'x\n// SPDX-License-Identifier: MIT\n' });
    expect(await main(deps)).toBe(1);
    expect(deps.err[0]).toBe(
      'packages/common/src/a.ts:2: SPDX licence tag: // SPDX-License-Identifier: MIT',
    );
    expect(deps.err[1]).toContain('APPROVED_THIRD_PARTY');
    expect(deps.err[1]).toContain('THIRD_PARTY_NOTICES.md');
  });

  it('exits 1 when it scanned nothing, rather than passing', async () => {
    const deps = depsFor({ 'scripts/a.ts': 'export {};\n' });
    expect(await main(deps)).toBe(1);
    expect(deps.out).toEqual([]);
    expect(deps.err).toEqual([
      'third-party code check scanned no files: no published package file was found.',
    ]);
  });

  it('exits 1 on an invalid approval alone, without the rewrite advice', async () => {
    const deps = depsFor({ 'packages/common/src/a.ts': 'export {};\n' }, [
      { path: 'packages/common/src/a.ts', source: 'https://example.com/a.ts', licence: 'MIT' },
    ]);
    expect(await main(deps)).toBe(1);
    expect(deps.err).toHaveLength(1);
    expect(deps.err[0]).toContain('remove the entry');
  });
});

describe('production wiring', () => {
  const fixture = '.tmp/check-third-party-code-fixture';
  // A run that stopped early may have left files behind.
  beforeAll(() => rm(fixture, { recursive: true, force: true }));
  afterAll(() => rm(fixture, { recursive: true, force: true }));

  it('resolves the repository root from a subfolder', async () => {
    const top = await repositoryRoot();
    expect(await repositoryRoot('packages')).toBe(top);
    expect(top).toBe(resolve('.'));
  });

  it('fails loudly outside a repository', async () => {
    await expect(repositoryRoot('/')).rejects.toThrow('git rev-parse failed');
    await expect(trackedFiles('/')).rejects.toThrow('git ls-files failed');
  });

  it('scans the published packages against the committed approval list', () => {
    const deps = productionDeps('.');
    expect(deps.packages).toBe(PUBLISHED_PACKAGES);
    expect(deps.approved).toBe(APPROVED_THIRD_PARTY);
  });

  it('reads files and the notices file against the given root', async () => {
    await mkdir(`${fixture}/packages/common/src`, { recursive: true });
    await writeFile(`${fixture}/packages/common/src/a.ts`, 'export {};\n');
    const deps = productionDeps(fixture);
    expect(await deps.readText('packages/common/src/a.ts')).toBe('export {};\n');
    expect(await deps.readNotices()).toBeNull();
    await writeFile(`${fixture}/THIRD_PARTY_NOTICES.md`, '- `packages/common/src/a.ts`\n');
    expect(await deps.readNotices()).toBe('- `packages/common/src/a.ts`\n');
  });

  it('reads text and treats a NUL byte as binary', async () => {
    await mkdir(fixture, { recursive: true });
    await writeFile(`${fixture}/text.ts`, 'export {};\n');
    await writeFile(`${fixture}/bin.png`, Buffer.from([0x89, 0x50, 0x00, 0x47]));
    await writeFile(
      `${fixture}/le.txt`,
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Copyright 2024 X', 'utf16le')]),
    );
    await writeFile(
      `${fixture}/be.txt`,
      Buffer.concat([
        Buffer.from([0xfe, 0xff]),
        Buffer.from('Copyright 2024 X', 'utf16le').swap16(),
      ]),
    );
    expect(await readTextFile(`${fixture}/le.txt`)).toBe('Copyright 2024 X');
    expect(await readTextFile(`${fixture}/be.txt`)).toBe('Copyright 2024 X');
    expect(await readTextFile(`${fixture}/text.ts`)).toBe('export {};\n');
    expect(await readTextFile(`${fixture}/bin.png`)).toBeNull();
  });

  it('lists tracked files from git, relative to the root', async () => {
    const files = await productionDeps(await repositoryRoot('packages')).listFiles();
    expect(files).toContain('scripts/check-third-party-code.ts');
    expect(files.every((path) => path !== '')).toBe(true);
  });

  it('passes on the committed tree', async () => {
    const result = await scanThirdPartyCode(productionDeps(await repositoryRoot()));
    expect(result.findings).toEqual([]);
    expect(result.invalidApprovals).toEqual([]);
    expect(result.scanned).toBeGreaterThan(1000);
  });

  it('logs and errors through the console', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const deps = productionDeps('.');
      deps.log('a');
      deps.error('b');
      expect(log).toHaveBeenCalledWith('a');
      expect(error).toHaveBeenCalledWith('b');
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });
});
