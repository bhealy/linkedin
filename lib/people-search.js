function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForSearchResults(page) {
  await page
    .waitForFunction(
      () => {
        const main = document.querySelector('main') || document.body;
        if (!main) {
          return false;
        }

        if (main.querySelector('a[href*="/in/"]')) {
          return true;
        }

        const text = (main.innerText || '').toLowerCase();
        if (
          text.includes('no results') ||
          text.includes("we couldn’t find") ||
          text.includes("we couldn't find") ||
          text.includes('try changing your search') ||
          text.includes('no people found')
        ) {
          return true;
        }

        const paginationControl =
          main.querySelector('button[aria-label*="Next"]') ||
          main.querySelector('a[aria-label*="Next"]') ||
          main.querySelector('button[aria-label*="next"]') ||
          main.querySelector('a[aria-label*="next"]');

        return Boolean(paginationControl);
      },
      { timeout: 8000 }
    )
    .catch(() => {});

  await sleep(800);
}

async function extractPeopleFromPage(page) {
  return page.evaluate(() => {
    if (!/search\/results\/people/.test(window.location.href)) {
      return { rows: [], error: 'not on people search page' };
    }

    const main = document.querySelector('main') || document.body;
    const normalize = (text) =>
      String(text || '')
        .replace(/[\s\u00a0\u202f]+/g, ' ')
        .trim();

    function getProfileHandle(href) {
      const match = (href || '').match(/\/in\/([^/?#]+)/);
      return match ? match[1] : null;
    }

    function extractNameFromAnchor(anchor) {
      let name = '';

      // New LinkedIn DOM: anchor wraps a div/p structure — pull name from first <p>
      const innerP = anchor.querySelector('p');
      if (innerP) {
        name = normalize(innerP.textContent);
      } else {
        // Legacy DOM: anchor contains direct text nodes and spans
        for (const child of anchor.childNodes) {
          if (child.nodeType === Node.TEXT_NODE) {
            name += child.textContent;
            continue;
          }

          if (child.nodeType !== Node.ELEMENT_NODE || child.tagName !== 'SPAN') {
            continue;
          }

          const isDecorative =
            child.querySelector('svg') || child.getAttribute('role') === 'img';
          if (!isDecorative) {
            name += child.textContent;
          }
        }
        name = normalize(name);
      }

      return name
        .replace(/^Status is (online|offline)\.?\s*/i, '')
        .replace(/'?s profile$/i, '')
        .replace(/\s*[•·].*$/, '')
        .trim();
    }

    function isPrimaryProfileLink(anchor) {
      const href = anchor.getAttribute('href') || '';
      if (!getProfileHandle(href)) {
        return false;
      }
      if (href.includes('/search/results/') || href.includes('/messaging/')) {
        return false;
      }

      // New LinkedIn DOM: anchor wraps <div><p>Name</p>...</div>
      // The anchor itself is not inside a <p>; instead it contains one.
      const innerP = anchor.querySelector('p');
      if (innerP) {
        const innerText = normalize(innerP.textContent);
        if (/mutual connection|shared connection|other mutual/i.test(innerText)) {
          return false;
        }
        // Valid if anchor is not inside a mutual-connections paragraph
        const outerP = anchor.closest('p');
        if (outerP && /mutual connection|shared connection|other mutual/i.test(normalize(outerP.textContent))) {
          return false;
        }
        return extractNameFromAnchor(anchor).length > 1;
      }

      // Legacy DOM: anchor is inside a <p>
      const paragraph = anchor.closest('p');
      if (!paragraph) {
        return false;
      }

      const paragraphText = normalize(paragraph.textContent);
      if (/mutual connection|shared connection|other mutual/i.test(paragraphText)) {
        return false;
      }

      if (/[•·]\s*(?:1st|2nd|3rd)/i.test(paragraphText)) {
        return true;
      }

      if (paragraphText.includes(',') && paragraphText.includes('&')) {
        return false;
      }

      return extractNameFromAnchor(anchor).length > 1;
    }

    function getResultCard(anchor) {
      const cards = [];
      let element = anchor;

      while (element && element !== main) {
        if (element.hasAttribute && element.hasAttribute('componentkey')) {
          cards.push(element);
        }
        element = element.parentElement;
      }

      return cards.length > 0 ? cards[cards.length - 1] : anchor.parentElement;
    }

    function extractPaginationInfo() {
      const normalizePage = (value) => {
        if (!/^\d+$/.test(value)) {
          return null;
        }
        return Number(value);
      };

      const nextControl =
        document.querySelector('button[aria-label*="Next"]') ||
        document.querySelector('a[aria-label*="Next"]') ||
        document.querySelector('button[aria-label*="next"]') ||
        document.querySelector('a[aria-label*="next"]');

      if (!nextControl) {
        return {
          currentPage: null,
          lastPageVisible: null,
          hasNext: null,
        };
      }

      const paginationScope =
        nextControl.closest('nav') ||
        nextControl.closest('ul') ||
        nextControl.closest('section') ||
        nextControl.closest('div') ||
        document.body;

      const pageNumbers = [];
      for (const el of paginationScope.querySelectorAll('button, a, span, li')) {
        const text = normalize(el.textContent);
        const page = normalizePage(text);
        if (page != null) {
          pageNumbers.push(page);
        }
      }

      const currentElement =
        paginationScope.querySelector('[aria-current="true"]') ||
        paginationScope.querySelector('[aria-current="page"]');
      let currentPage = null;
      if (currentElement) {
        currentPage = normalizePage(normalize(currentElement.textContent));
      }

      if (currentPage == null) {
        const fromUrl = Number(
          new URL(window.location.href).searchParams.get('page')
        );
        if (Number.isFinite(fromUrl) && fromUrl > 0) {
          currentPage = fromUrl;
        }
      }

      const disabled =
        nextControl.hasAttribute('disabled') ||
        nextControl.getAttribute('aria-disabled') === 'true' ||
        nextControl.closest('[aria-disabled="true"]');

      return {
        currentPage,
        lastPageVisible: pageNumbers.length > 0 ? Math.max(...pageNumbers) : null,
        hasNext: !disabled,
      };
    }

    function detectNoResults() {
      const text = normalize((main.innerText || '').toLowerCase());
      if (
        text.includes('no results found') ||
        text.includes('no results') ||
        text.includes("we couldn't find") ||
        text.includes('try removing filters') ||
        text.includes('remove all filters') ||
        text.includes('try rephrasing your search')
      ) {
        return true;
      }

      return Boolean(
        main.querySelector('button[aria-label*="Remove all filters"]') ||
          main.querySelector('a[aria-label*="Remove all filters"]')
      );
    }

    function detectBlankResultsState() {
      const hasProfileLinks = Boolean(main.querySelector('a[href*="/in/"]'));
      if (hasProfileLinks) {
        return false;
      }

      const hasPaginator = Boolean(
        main.querySelector('button[aria-label*="Next"]') ||
          main.querySelector('a[aria-label*="Next"]') ||
          main.querySelector('button[aria-label*="next"]') ||
          main.querySelector('a[aria-label*="next"]')
      );
      if (hasPaginator) {
        return false;
      }

      const hasLoadingState = Boolean(
        main.querySelector('[aria-busy="true"]') ||
          main.querySelector('[role="progressbar"]')
      );
      if (hasLoadingState) {
        return false;
      }

      const text = normalize((main.innerText || '').toLowerCase());
      const hasBlankScreenSignals =
        text.includes('your job search powered by your network') ||
        text.includes('privacy & terms') ||
        text.includes('linkedin corporation');

      return hasBlankScreenSignals;
    }

    const rows = [];
    const seenHandles = new Set();

    for (const anchor of main.querySelectorAll('a[href*="/in/"]')) {
      if (!isPrimaryProfileLink(anchor)) {
        continue;
      }

      const handle = getProfileHandle(anchor.getAttribute('href'));
      if (!handle || seenHandles.has(handle)) {
        continue;
      }

      const name = extractNameFromAnchor(anchor);
      if (!name) {
        continue;
      }

      const card = getResultCard(anchor);
      if (!card) {
        continue;
      }

      seenHandles.add(handle);

      let headline = '';
      let currentRole = '';

      // Find the name anchor so we can skip paragraphs nested inside it
      // (in new LinkedIn DOM the name <p> lives inside the anchor)
      const nameAnchor = card.querySelector(`a[href*="${handle}"]`);

      for (const paragraph of card.querySelectorAll('p')) {
        // Skip the name paragraph that lives inside the profile link anchor
        if (nameAnchor && nameAnchor.contains(paragraph)) {
          const pText = normalize(paragraph.textContent);
          // If this inner paragraph is the headline (not the name), capture it
          if (pText && pText !== name && !pText.startsWith(`${name} `)) {
            if (!headline && !/mutual connection|shared connection|other mutual/i.test(pText)) {
              headline = pText;
            }
          }
          continue;
        }

        const text = normalize(paragraph.textContent);
        if (!text) {
          continue;
        }
        if (/mutual connection|shared connection|other mutual/i.test(text)) {
          continue;
        }
        if (/^(Message|Connect|Follow|View profile|Pending|Remove)$/i.test(text)) {
          continue;
        }
        if (text.includes(name) && /[•·]\s*(?:1st|2nd|3rd)/i.test(text)) {
          continue;
        }
        if (/^Current:/i.test(text)) {
          currentRole = text.replace(/^Current:\s*/i, '');
          continue;
        }
        if (/^[•·]\s*(?:1st|2nd|3rd)/i.test(text)) {
          continue;
        }
        if (/^Connected on /i.test(text)) {
          continue;
        }
        if (!headline && text !== name && !text.startsWith(`${name} `)) {
          headline = text;
        }
      }

      rows.push({
        name,
        title: headline,
        currentRole,
        profileUrl: `https://www.linkedin.com/in/${handle}/`,
      });
    }

    return {
      rows,
      pagination: extractPaginationInfo(),
      noResults: detectNoResults(),
      blankResults: detectBlankResultsState(),
    };
  });
}

module.exports = {
  waitForSearchResults,
  extractPeopleFromPage,
};
