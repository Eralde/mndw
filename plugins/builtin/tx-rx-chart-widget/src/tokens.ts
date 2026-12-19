import {InjectionToken} from '@angular/core';
import type {PluginRciManager, PluginStorage} from '@mndw/sdk';
import type {PluginInterfaces} from '@mndw/sdk/interfaces';

// Preserve plugin-local imports while sharing the SDK token identity used by the provider.
export {TRANSLATOR} from '@mndw/sdk/angular';

export const RCI_MANAGER = new InjectionToken<PluginRciManager>('RCI_MANAGER');
export const PLUGIN_STORAGE = new InjectionToken<PluginStorage>('PLUGIN_STORAGE');
export const PLUGIN_INTERFACES = new InjectionToken<PluginInterfaces>('PLUGIN_INTERFACES');
