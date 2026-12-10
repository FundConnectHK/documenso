import { type RefObject, useEffect } from 'react';

const scrollToPageAttribute = 'data-scroll-to-page';

/**
 * Watch for `data-scroll-to-page` attribute changes on a container element.
 *
 * When set (by `validateFieldsInserted`, `handleOnNextFieldClick`, or similar),
 * scroll the virtual list to the requested page and clear the attribute.
 *
 * This is the communication bridge between field validation logic (which knows
 * which page to scroll to) and the virtual list (which knows how to scroll).
 */
export const useScrollToPage = (
  contentRef: RefObject<HTMLElement | null>,
  scrollToItem: (index: number) => void,
  isReady: boolean,
) => {
  useEffect(() => {
    const content = contentRef.current;

    if (!content || !isReady) {
      return;
    }

    const scrollToRequestedPage = () => {
      const requestedPage = content.getAttribute(scrollToPageAttribute);

      if (requestedPage === null) {
        return;
      }

      content.removeAttribute(scrollToPageAttribute);

      const pageNumber = Number.parseInt(requestedPage, 10);

      if (pageNumber >= 1) {
        // Pages are 1-indexed, virtual list items are 0-indexed.
        scrollToItem(pageNumber - 1);
      }
    };

    const observer = new MutationObserver(scrollToRequestedPage);
    observer.observe(content, { attributes: true, attributeFilter: [scrollToPageAttribute] });

    // Handle a request that arrived before the virtual list had measured its width.
    scrollToRequestedPage();

    return () => observer.disconnect();
  }, [contentRef, scrollToItem, isReady]);
};
