/** @internal */
export const ERROR_BRAND: unique symbol = Symbol.for('@mndw/sdk/error-brand');

interface InstanceTarget {
  readonly prototype: object;
  readonly [Symbol.hasInstance]: (value: unknown) => boolean;
}

/** @internal */
export const isBrandedInstance = (target: InstanceTarget, value: unknown): boolean => {
  if (Function.prototype[Symbol.hasInstance].call(target, value)) {
    return true;
  }

  const targetBrand = Object.getOwnPropertyDescriptor(target, ERROR_BRAND)?.value;

  if (typeof targetBrand !== 'string' || (typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return false;
  }

  let prototype = Object.getPrototypeOf(value) as object | null;

  while (prototype !== null) {
    const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;

    if (typeof constructor === 'function') {
      const constructorBrand = Object.getOwnPropertyDescriptor(constructor, ERROR_BRAND)?.value;

      if (constructorBrand === targetBrand) {
        return true;
      }
    }

    prototype = Object.getPrototypeOf(prototype) as object | null;
  }

  return false;
};
