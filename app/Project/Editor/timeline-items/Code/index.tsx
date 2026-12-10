import { type FunctionComponent, type Ref } from 'preact';
import { type DeepSignal } from 'deepsignal';
import { Signal, useComputed } from '@preact/signals';
import { useRef } from 'preact/hooks';
import { createHighlighter } from 'shiki';
import { diffChars, diffLines, diffWordsWithSpace } from 'diff';

import type {
  Code as CodeConfig,
  CodeTimelineItemUpdate,
} from '../../../../../project-schema/timeline-items/code';
import useSignalLayoutEffect from '../../../../utils/useSignalLayoutEffect';
import { waitUntil } from '../../../../utils/waitUntil';
import { parseTime } from '../../../../utils/time';
import { getFile } from '../../../../utils/file';
import styles from './styles.module.css';
import { shallowEqual } from '../../../../utils/shallowEqual';
import { mulberry32 } from '../../../../utils/mulberry32';
import { useComputedShallow } from '../../../../utils/useComputedShallow';
import BaseContainer from '../../BaseContainer';
import { findText } from '../../../../utils/findText';
import { getStartTime } from '../../../../utils/timeline-item';
import { getPatchedCSSLang } from './shiki-patches';

const theme = 'dark-plus';

// Wraps lines that are being removed in 'lines' mode. They stay in the DOM
// after the animation, so they must be ignored when searching for highlights.
const removedLinesClass = 'removed-lines';

// TODO: optimise highlighter
const syntaxHighlighterP = createHighlighter({
  langs: [
    'javascript',
    'html',
    'xml',
    getPatchedCSSLang(),
    'mdx',
    'scss',
    'jsx',
    'rust',
    'http',
  ],
  themes: [theme],
});

function getLang(lang: string | undefined, source: string | undefined): string {
  if (!source) return 'plain';
  if (lang) return lang;
  return source.split('.').slice(-1)[0];
}

// An element hidden with display: none while from <= time < to (relative to
// the update start). Firefox doesn't support animating 'display' with Web
// Animations, so these are applied directly rather than as animations.
interface HideStep {
  el: HTMLElement;
  from: number;
  to: number;
}

function applyHideSteps(steps: HideStep[], time: number) {
  for (const { el, from, to } of steps) {
    el.style.display = time >= from && time < to ? 'none' : '';
  }
}

interface Props {
  time: Signal<number>;
  projectDir: FileSystemDirectoryHandle;
  config: DeepSignal<CodeConfig>;
  parentStart: number;
}

const Code: FunctionComponent<Props> = ({
  config,
  time,
  projectDir,
  parentStart,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const codeContainerRef = useRef<HTMLDivElement>(null);
  const codeReady = useRef<Promise<void>>(Promise.resolve());

  const activeTimelineItems = useComputedShallow(() => {
    if (!config.timeline) return [];
    return config.timeline.filter(
      (item) =>
        time.value >= parseTime(item.start) &&
        ('end' in item && item.end !== undefined
          ? time.value < parseTime(item.end)
          : true),
    );
  });

  const currentPrevCodeItems = useComputed(() => {
    return [
      {
        type: 'update',
        source: config.source,
        lang: config.lang,
        slice: config.slice,
        start: getStartTime(config, parentStart),
      },
      ...activeTimelineItems.value.filter((item) => item.type === 'update'),
    ]
      .slice(-2)
      .reverse() as [
      CodeTimelineItemUpdate,
      CodeTimelineItemUpdate | undefined,
    ];
  });

  const currentFileSource = useComputed(
    () => currentPrevCodeItems.value[0].source || config.source,
  );
  const prevFileSource = useComputed(() =>
    currentPrevCodeItems.value[1]
      ? currentPrevCodeItems.value[1].source || config.source
      : null,
  );

  const currentFileTextPromise = useComputed(async () => {
    if (!currentFileSource.value) return '';
    const file = await getFile(projectDir, currentFileSource.value);
    return file.text();
  });

  const prevFileTextPromise = useComputed(async () => {
    if (!prevFileSource.value) return null;
    const file = await getFile(projectDir, prevFileSource.value);
    return file.text();
  });

  const currentAnimations = useRef<Animation[]>([]);
  const currentHideSteps = useRef<HideStep[]>([]);

  const previousChangeData: Ref<{
    prevText: string | null;
    text: string;
    animMode: CodeTimelineItemUpdate['animMode'];
    start: number | string;
    lang: string | undefined;
  } | null> = useRef(null);

  useSignalLayoutEffect(() => {
    let aborted = false;

    const currentCodeItem = currentPrevCodeItems.value[0];
    const prevCodeItem = currentPrevCodeItems.value[1];
    const currentTextPromise = currentFileTextPromise.value;
    const prevTextPromise = prevFileTextPromise.value;
    const currentFile = currentFileSource.value;
    const currentLang = currentCodeItem.lang || config.lang;
    const currentStart = currentCodeItem.start;
    const animMode = currentCodeItem.animMode;

    const p = (async () => {
      let text = await currentTextPromise;
      let prevText = await prevTextPromise;

      const syntaxHighlighter = await syntaxHighlighterP;
      if (aborted) return;

      if (currentCodeItem.slice) {
        const startIndex =
          currentCodeItem.slice.startAfter !== undefined
            ? text.indexOf(currentCodeItem.slice.startAfter) +
              currentCodeItem.slice.startAfter.length
            : 0;

        const endIndex =
          currentCodeItem.slice.endBefore !== undefined
            ? text.indexOf(currentCodeItem.slice.endBefore, startIndex)
            : text.length;

        text = text.slice(startIndex, endIndex);
      }

      if (prevCodeItem && prevCodeItem.slice) {
        const startIndex =
          prevCodeItem.slice.startAfter !== undefined
            ? prevText!.indexOf(prevCodeItem.slice.startAfter) +
              prevCodeItem.slice.startAfter.length
            : 0;

        const endIndex =
          prevCodeItem.slice.endBefore !== undefined
            ? prevText!.indexOf(prevCodeItem.slice.endBefore, startIndex)
            : prevText!.length;

        prevText = prevText!.slice(startIndex, endIndex);
      }

      // Remove lines that contain only "prettier-ignore" lines when trimmed
      const ignoredLines = new Set([
        '// prettier-ignore',
        '<!-- prettier-ignore -->',
        '/* prettier-ignore */',
      ]);

      text = text
        .split('\n')
        .filter((line) => !ignoredLines.has(line.trim()))
        .join('\n');

      if (prevText !== null) {
        prevText = prevText
          .split('\n')
          .filter((line) => !ignoredLines.has(line.trim()))
          .join('\n');
      }

      const changeData = {
        prevText,
        text,
        animMode,
        lang: currentLang,
        start: currentStart,
      };

      const prevData = previousChangeData.current;

      previousChangeData.current = changeData;

      if (shallowEqual(prevData, changeData)) return;

      for (const anim of currentAnimations.current) {
        anim.cancel();
      }

      currentAnimations.current = [];
      currentHideSteps.current = [];

      if (prevText === null) {
        codeContainerRef.current!.innerHTML = syntaxHighlighter.codeToHtml(
          text,
          {
            lang: getLang(currentLang, currentFile),
            theme,
          },
        );
        return;
      }

      const diff =
        currentCodeItem.animMode === 'lines'
          ? diffLines(prevText, text)
          : currentCodeItem.animMode === 'words-smooth'
            ? diffWordsWithSpace(prevText, text)
            : currentCodeItem.animMode === 'chars' ||
                currentCodeItem.animMode === 'chars-smooth'
              ? diffChars(prevText, text)
              : undefined;

      codeContainerRef.current!.innerHTML = syntaxHighlighter.codeToHtml(
        prevText,
        {
          lang: getLang(currentLang, currentFile),
          theme,
        },
      );

      const oldContent = codeContainerRef.current!.firstElementChild!;

      codeContainerRef.current!.innerHTML = syntaxHighlighter.codeToHtml(text, {
        lang: getLang(currentLang, currentFile),
        theme,
      });

      const currentStartNum = parseTime(currentStart);

      if (animMode === 'chars') {
        codeContainerRef.current?.prepend(oldContent);

        let delStart = 0;
        let addStart = 0;

        for (const diffEntry of diff!) {
          if (!diffEntry.removed && !diffEntry.added) {
            delStart += diffEntry.count;
            addStart += diffEntry.count;
            continue;
          }

          if (diffEntry.added) {
            const addEnd = addStart + diffEntry.count;
            const walker = document.createTreeWalker(
              oldContent.nextElementSibling!,
              NodeFilter.SHOW_TEXT,
            );
            let charIndex = 0;
            let node: Text | null;

            while ((node = walker.nextNode() as Text)) {
              if (node.data.length === 0) continue;
              if (addStart < charIndex + node.data.length) {
                const range = document.createRange();
                range.setStart(node, Math.max(0, addStart - charIndex));
                range.setEnd(node, range.startOffset + 1);
                const wrapper = document.createElement('span');
                wrapper.className = 'add-wrapper';
                range.surroundContents(wrapper);
                // Move forward one to account for the new text node we just made
                walker.nextNode();
                charIndex += node.data.length + 1;
              } else {
                charIndex += node.data.length;
              }
              if (charIndex >= addEnd) break;
            }

            addStart += diffEntry.count;
            continue;
          }

          const delEnd = delStart + diffEntry.count;
          const walker = document.createTreeWalker(
            oldContent,
            NodeFilter.SHOW_TEXT,
          );
          let charIndex = 0;
          let node: Text | null;

          while ((node = walker.nextNode() as Text)) {
            if (node.data.length === 0) continue;
            if (delStart < charIndex + node.data.length) {
              const range = document.createRange();
              range.setStart(node, Math.max(0, delStart - charIndex));
              range.setEnd(node, range.startOffset + 1);
              const wrapper = document.createElement('span');
              wrapper.className = 'del-wrapper';
              range.surroundContents(wrapper);
              // Move forward one to account for the new text node we just made
              walker.nextNode();
              charIndex += node.data.length + 1;
            } else {
              charIndex += node.data.length;
            }
            if (charIndex >= delEnd) break;
          }

          delStart += diffEntry.count;
        }

        // Animate
        const delEls =
          codeContainerRef.current!.querySelectorAll('.del-wrapper');
        let delDuration = 0;

        for (const [i, el] of [...delEls].reverse().entries()) {
          delDuration = 70 * i;
          currentHideSteps.current.push({
            el: el as HTMLElement,
            from: delDuration,
            to: Infinity,
          });
        }

        const addStartAnimTime = delDuration ? delDuration + 100 : 0;

        // Make the swap
        currentHideSteps.current.push(
          {
            el: oldContent as HTMLElement,
            from: addStartAnimTime,
            to: Infinity,
          },
          {
            el: oldContent.nextElementSibling as HTMLElement,
            from: 0,
            to: addStartAnimTime,
          },
        );

        const addEls =
          codeContainerRef.current!.querySelectorAll('.add-wrapper');

        let typeDelay = addStartAnimTime;
        const rand = mulberry32(currentStartNum);

        for (const el of addEls) {
          typeDelay += Math.pow(rand(), 2) * 150 + 20;
          currentHideSteps.current.push({
            el: el as HTMLElement,
            from: 0,
            to: typeDelay,
          });
        }

        applyHideSteps(currentHideSteps.current, time.value - currentStartNum);
      } else if (animMode === 'chars-smooth' || animMode === 'words-smooth') {
        codeContainerRef.current?.prepend(oldContent);

        let delStart = 0;
        let addStart = 0;

        for (const diffEntry of diff!) {
          if (!diffEntry.removed && !diffEntry.added) {
            delStart += diffEntry.value.length;
            addStart += diffEntry.value.length;
            continue;
          }

          if (diffEntry.added) {
            const addEnd = addStart + diffEntry.value.length;

            // Split the added text on newlines
            const addedText = text.slice(addStart, addEnd);
            const segments = addedText.split('\n');

            let segmentStart = addStart;
            for (let i = 0; i < segments.length; i++) {
              const segment = segments[i];
              if (segment.length === 0) {
                segmentStart += 1; // Skip the newline
                continue;
              }

              const segmentEnd = segmentStart + segment.length;
              const walker = document.createTreeWalker(
                oldContent.nextElementSibling!,
                NodeFilter.SHOW_TEXT,
              );
              let charIndex = 0;
              let node: Text | null;
              let rangeStart: { node: Text; offset: number } | null = null;
              let rangeEnd: { node: Text; offset: number } | null = null;

              while ((node = walker.nextNode() as Text)) {
                if (node.data.length === 0) continue;

                const nodeEnd = charIndex + node.data.length;

                // Check if this node contains the start of our segment
                if (rangeStart === null && segmentStart < nodeEnd) {
                  rangeStart = {
                    node,
                    offset: Math.max(0, segmentStart - charIndex),
                  };
                }

                // Check if this node contains the end of our segment
                if (rangeEnd === null && segmentEnd <= nodeEnd) {
                  rangeEnd = {
                    node,
                    offset: Math.max(0, segmentEnd - charIndex),
                  };
                  break;
                }

                charIndex += node.data.length;
              }

              // Create a single wrapper for this segment
              if (rangeStart && rangeEnd) {
                const range = document.createRange();
                range.setStart(rangeStart.node, rangeStart.offset);
                range.setEnd(rangeEnd.node, rangeEnd.offset);
                const wrapper = document.createElement('span');
                wrapper.className = styles.addWrapperSmooth;
                const contents = range.extractContents();
                wrapper.append(contents);
                range.insertNode(wrapper);
              }

              segmentStart = segmentEnd + 1; // +1 for the newline
            }

            addStart += diffEntry.value.length;
            continue;
          }

          const delEnd = delStart + diffEntry.value.length;

          // Split the deleted text on newlines
          const deletedText = prevText.slice(delStart, delEnd);
          const segments = deletedText.split('\n');

          let segmentStart = delStart;
          for (let i = 0; i < segments.length; i++) {
            const segment = segments[i];
            if (segment.length === 0) {
              segmentStart += 1; // Skip the newline
              continue;
            }

            const segmentEnd = segmentStart + segment.length;
            const walker = document.createTreeWalker(
              oldContent,
              NodeFilter.SHOW_TEXT,
            );
            let charIndex = 0;
            let node: Text | null;
            let rangeStart: { node: Text; offset: number } | null = null;
            let rangeEnd: { node: Text; offset: number } | null = null;

            while ((node = walker.nextNode() as Text)) {
              if (node.data.length === 0) continue;

              const nodeEnd = charIndex + node.data.length;

              // Check if this node contains the start of our segment
              if (rangeStart === null && segmentStart < nodeEnd) {
                rangeStart = {
                  node,
                  offset: Math.max(0, segmentStart - charIndex),
                };
              }

              // Check if this node contains the end of our segment
              if (rangeEnd === null && segmentEnd <= nodeEnd) {
                rangeEnd = {
                  node,
                  offset: Math.max(0, segmentEnd - charIndex),
                };
                break;
              }

              charIndex += node.data.length;
            }

            // Create a single wrapper for this segment
            if (rangeStart && rangeEnd) {
              const range = document.createRange();
              range.setStart(rangeStart.node, rangeStart.offset);
              range.setEnd(rangeEnd.node, rangeEnd.offset);
              const wrapper = document.createElement('span');
              wrapper.className = styles.delWrapperSmooth;
              const contents = range.extractContents();
              wrapper.append(contents);
              range.insertNode(wrapper);
            }

            segmentStart = segmentEnd + 1; // +1 for the newline
          }

          delStart += diffEntry.value.length;
        }

        // Animate
        const delEls = codeContainerRef.current!.querySelectorAll(
          `.${styles.delWrapperSmooth}`,
        );
        const addEls = codeContainerRef.current!.querySelectorAll(
          `.${styles.addWrapperSmooth}`,
        );
        // Measure before animating, as animations affect layout.
        // Explicit sizes are used, as not all browsers can animate to/from 'auto'.
        const delWidths = [...delEls].map((el) => getComputedStyle(el).width);
        const addWidths = [...addEls].map((el) => getComputedStyle(el).width);
        let delay = 0;

        for (const [i, el] of [...delEls].entries()) {
          const duration = 250;
          // No fill backwards, so 'auto' applies before the animation.
          const anim = el.animate([{ width: delWidths[i] }, { width: '0' }], {
            duration,
            easing: 'ease',
            fill: 'forwards',
          });
          anim.pause();
          anim.currentTime = time.value - currentStartNum;
          currentAnimations.current.push(anim);

          delay = duration;
        }

        if (delay) delay += 100;

        // Make the swap
        currentHideSteps.current.push(
          { el: oldContent as HTMLElement, from: delay, to: Infinity },
          {
            el: oldContent.nextElementSibling as HTMLElement,
            from: 0,
            to: delay,
          },
        );
        applyHideSteps(currentHideSteps.current, time.value - currentStartNum);

        for (const [i, el] of addEls.entries()) {
          const duration = 250;
          // No fill forwards, so 'auto' takes over after the animation.
          const anim = el.animate([{ width: '0' }, { width: addWidths[i] }], {
            duration,
            easing: 'ease',
            delay,
            fill: 'backwards',
          });
          anim.pause();
          anim.currentTime = time.value - currentStartNum;
          currentAnimations.current.push(anim);
        }
      } else if (animMode === 'lines') {
        const lines = codeContainerRef.current!.querySelectorAll('.line');
        const oldLines = oldContent.querySelectorAll('.line');

        let lineDiff = 0;
        let oldLineDiff = 0;
        const wrappers: { wrapper: HTMLElement; removed: boolean }[] = [];

        for (const diffEntry of diff!) {
          if (diffEntry.removed === true) {
            const wrapper = document.createElement('div');
            wrapper.className = removedLinesClass;
            wrapper.style.overflow = 'clip';

            if (lines[lineDiff]) {
              lines[lineDiff].before(wrapper);
            } else {
              codeContainerRef
                .current!.querySelector('code')!
                .append('\n', wrapper);
            }

            for (let i = 0; i < diffEntry.count; i++) {
              const line = oldLines[oldLineDiff + i];
              wrapper.append(
                line,
                // Need to include next text node, which is often a newline
                line.nextSibling || '',
              );
            }

            wrappers.push({ wrapper, removed: true });
          } else if (diffEntry.added === true) {
            const wrapper = document.createElement('div');
            wrapper.style.overflow = 'clip';
            lines[lineDiff].before(wrapper);

            for (let i = 0; i < diffEntry.count; i++) {
              const line = lines[lineDiff + i];
              wrapper.append(
                line,
                // Need to include next text node, which is often a newline
                line.nextSibling || '',
              );
            }

            wrappers.push({ wrapper, removed: false });
          }

          if (diffEntry.removed === false) {
            lineDiff += diffEntry.count;
          }
          if (diffEntry.added === false) {
            oldLineDiff += diffEntry.count;
          }
        }

        // Measure before animating, as animations affect layout.
        // Explicit sizes are used, as not all browsers can animate to/from 'auto'.
        const heights = wrappers.map(
          ({ wrapper }) => getComputedStyle(wrapper).height,
        );

        for (const [i, { wrapper, removed }] of wrappers.entries()) {
          // Fill only on the 0 side, so 'auto' applies otherwise.
          const anim = wrapper.animate(
            removed
              ? [{ height: heights[i] }, { height: '0' }]
              : [{ height: '0' }, { height: heights[i] }],
            {
              duration: 300,
              easing: 'ease',
              fill: removed ? 'forwards' : 'none',
            },
          );

          anim.pause();
          anim.currentTime = time.value - currentStartNum;
          currentAnimations.current.push(anim);
        }
      }
    })();

    codeReady.current = p;

    waitUntil(p);

    return () => {
      aborted = true;
    };
  });

  useSignalLayoutEffect(() => {
    const start = parseTime(currentPrevCodeItems.value[0].start);
    const timeVal = time.value;

    for (const anim of currentAnimations.current) {
      anim.currentTime = timeVal - start;
    }

    applyHideSteps(currentHideSteps.current, timeVal - start);
  });

  const activeHighlights = useComputedShallow(() => {
    if (!config.timeline) return [];
    return activeTimelineItems.value.filter(
      (item) => item.type === 'highlight',
    );
  });

  useSignalLayoutEffect(() => {
    const highlights = activeHighlights.value;
    if (highlights.length === 0) return;

    let aborted = false;

    (async () => {
      await codeReady.current;
      if (aborted) return;

      // During 'chars' & smooth updates, the old code is kept as a hidden
      // sibling before the new code. Only search the new code.
      const codeEl = codeContainerRef.current!.lastElementChild;
      if (!codeEl) return;

      const highlightEls =
        containerRef.current!.querySelectorAll<HTMLDivElement>(
          `.${styles.highlight}`,
        );
      const containerRect = codeContainerRef.current!.getBoundingClientRect();

      for (const [i, el] of highlightEls.entries()) {
        const highlight = highlights[i];
        const range = findText(highlight.text, {
          root: codeEl,
          index: highlight.index || 0,
          filter: (node) =>
            !node.parentElement?.closest(`.${removedLinesClass}`),
        });

        if (!range) {
          console.error(
            `Could not find text to highlight: "${highlight.text}"`,
          );
          continue;
        }

        const rect = range.getBoundingClientRect();

        el.style.top = `${rect.top - containerRect.top}px`;
        el.style.height = `${rect.height}px`;
        el.style.left = `${rect.left - containerRect.left}px`;
        el.style.width = `${rect.width}px`;
      }
    })();

    return () => {
      aborted = true;
    };
  });

  console.log('code render');

  return (
    <div class={styles.container} ref={containerRef}>
      <div class={styles.highlights}>
        {activeHighlights.value.map((highlight) => (
          <div
            class={styles.highlight}
            key={`${highlight.index || 0}:${highlight.text}`}
          >
            <BaseContainer
              class={styles.highlightInner}
              time={time}
              exit={
                highlight.end !== undefined
                  ? { type: 'fade', end: parseTime(highlight.end) }
                  : undefined
              }
              styles={{
                clipPath: 'inset(0 100% 0 0 round 0.2em)',
              }}
              timeline={[
                {
                  type: 'add-styles',
                  styles: { clipPath: 'inset(0 round 0.2em)' },
                  start: parseTime(highlight.start),
                  transition: { duration: 300, easing: 'ease' },
                },
              ]}
            />
          </div>
        ))}
      </div>
      <div class={styles.codeContainer} ref={codeContainerRef} />
    </div>
  );
};

export default Code;
