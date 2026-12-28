import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { PublicProductImageDto } from '../../types/catalog.ts';

export interface ProductImageGalleryProps {
  productId: string;
  productName: string;
  images: readonly PublicProductImageDto[];
  selectedVariantId: string | null;
}

function findInitialImageIndex(
  images: readonly PublicProductImageDto[],
  selectedVariantId: string | null,
): number {
  if (images.length === 0) {
    return 0;
  }
  if (selectedVariantId) {
    const variantMatch = images.findIndex((img) => img.variantId === selectedVariantId);
    if (variantMatch !== -1) {
      return variantMatch;
    }
  }
  const productLevelMatch = images.findIndex((img) => img.variantId === null);
  return productLevelMatch !== -1 ? productLevelMatch : 0;
}

/**
 * Accessible product image gallery supporting zero, one, or multiple images,
 * broken-image fallbacks, keyboard navigation, and variant-linked image selection.
 */
export function ProductImageGallery({
  productId,
  productName,
  images,
  selectedVariantId,
}: ProductImageGalleryProps) {
  const [activeIndex, setActiveIndex] = useState<number>(() =>
    findInitialImageIndex(images, selectedVariantId),
  );
  const [failedImageIds, setFailedImageIds] = useState<Set<string>>(() => new Set());

  const prevProductIdRef = useRef(productId);
  const prevVariantIdRef = useRef(selectedVariantId);

  useEffect(() => {
    const productChanged = prevProductIdRef.current !== productId;
    const variantChanged = prevVariantIdRef.current !== selectedVariantId;

    prevProductIdRef.current = productId;
    prevVariantIdRef.current = selectedVariantId;

    if (productChanged) {
      setFailedImageIds(new Set());
      setActiveIndex(findInitialImageIndex(images, selectedVariantId));
      return;
    }

    if (variantChanged) {
      if (selectedVariantId) {
        const variantMatch = images.findIndex((img) => img.variantId === selectedVariantId);
        if (variantMatch !== -1) {
          setActiveIndex(variantMatch);
          return;
        }
      }

      // Preserve a product-level image if already viewing one; otherwise switch to the first product-level image.
      setActiveIndex((current) => {
        const currentImage = images[current];
        if (currentImage && currentImage.variantId === null) {
          return current;
        }
        const productLevelMatch = images.findIndex((img) => img.variantId === null);
        return productLevelMatch !== -1 ? productLevelMatch : 0;
      });
    }
  }, [productId, selectedVariantId, images]);

  const safeIndex = images.length > 0 ? Math.min(Math.max(activeIndex, 0), images.length - 1) : 0;
  const activeImage = images[safeIndex] ?? null;
  const hasMultipleImages = images.length > 1;

  const markImageFailed = (imageId: string) => {
    setFailedImageIds((prev) => {
      if (prev.has(imageId)) {
        return prev;
      }
      const next = new Set(prev);
      next.add(imageId);
      return next;
    });
  };

  const goToPrevious = () => {
    if (!hasMultipleImages) return;
    setActiveIndex((prev) => (prev - 1 + images.length) % images.length);
  };

  const goToNext = () => {
    if (!hasMultipleImages) return;
    setActiveIndex((prev) => (prev + 1) % images.length);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!hasMultipleImages) return;

    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      goToPrevious();
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      goToNext();
    } else if (event.key === 'Home') {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setActiveIndex(images.length - 1);
    }
  };

  const activeImageFailed = activeImage ? failedImageIds.has(activeImage.id) : false;

  return (
    <section
      aria-label={`${productName} image gallery`}
      onKeyDown={handleKeyDown}
      className="space-y-4"
    >
      <div className="relative aspect-square w-full overflow-hidden rounded-2xl border border-neutral-200 bg-[var(--color-surface-muted)]">
        {activeImage && activeImage.url && !activeImageFailed ? (
          <img
            src={activeImage.url}
            alt={activeImage.altText ?? `${productName} image ${safeIndex + 1}`}
            onError={() => markImageFailed(activeImage.id)}
            className="h-full w-full object-contain p-4 sm:p-6"
          />
        ) : (
          <div
            role="img"
            aria-label={
              activeImageFailed
                ? `${productName} image unavailable`
                : `No image available for ${productName}`
            }
            className="flex h-full w-full items-center justify-center px-4 text-center text-sm font-medium text-neutral-500"
          >
            {activeImageFailed ? 'Image unavailable' : 'No image available'}
          </div>
        )}

        {hasMultipleImages && (
          <>
            <button
              type="button"
              onClick={goToPrevious}
              aria-label="Previous product image"
              className="absolute top-1/2 left-3 inline-flex min-h-[44px] min-w-[44px] -translate-y-1/2 items-center justify-center rounded-full border border-neutral-300 bg-white/95 px-3 text-sm font-semibold text-neutral-900 shadow-sm transition-colors hover:border-black hover:bg-white"
            >
              <span aria-hidden="true">&larr;</span>
            </button>
            <button
              type="button"
              onClick={goToNext}
              aria-label="Next product image"
              className="absolute top-1/2 right-3 inline-flex min-h-[44px] min-w-[44px] -translate-y-1/2 items-center justify-center rounded-full border border-neutral-300 bg-white/95 px-3 text-sm font-semibold text-neutral-900 shadow-sm transition-colors hover:border-black hover:bg-white"
            >
              <span aria-hidden="true">&rarr;</span>
            </button>

            <p
              aria-live="polite"
              className="absolute right-3 bottom-3 rounded-full bg-white/90 px-3 py-1 text-xs font-medium text-neutral-700"
            >
              {safeIndex + 1} / {images.length}
            </p>
          </>
        )}
      </div>

      {hasMultipleImages && (
        <ul className="grid grid-cols-4 gap-3 sm:grid-cols-5">
          {images.map((image, index) => {
            const isSelected = index === safeIndex;
            const isFailed = failedImageIds.has(image.id);

            return (
              <li key={image.id}>
                <button
                  type="button"
                  onClick={() => setActiveIndex(index)}
                  aria-label={`View image ${index + 1} of ${images.length}`}
                  aria-current={isSelected ? 'true' : undefined}
                  className={[
                    'flex aspect-square min-h-[44px] w-full items-center justify-center overflow-hidden rounded-xl border bg-[var(--color-surface-muted)] p-1.5 transition-colors',
                    isSelected
                      ? 'border-2 border-black'
                      : 'border-neutral-200 hover:border-neutral-400',
                  ].join(' ')}
                >
                  {image.url && !isFailed ? (
                    <img
                      src={image.url}
                      alt={image.altText ?? `${productName} thumbnail ${index + 1}`}
                      loading="lazy"
                      onError={() => markImageFailed(image.id)}
                      className="h-full w-full object-contain"
                    />
                  ) : (
                    <span className="text-[11px] font-medium text-neutral-500">
                      Unavailable
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export default ProductImageGallery;
