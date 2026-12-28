// The tests compile components and services in the browser-less runner, so they need the JIT compiler. The
// plugins themselves are compiled ahead of time and never import it.
import '@angular/compiler';
import 'zone.js';
import 'zone.js/testing';
import {destroyPlatform} from '@angular/core';
import {getTestBed} from '@angular/core/testing';
import {BrowserTestingModule, platformBrowserTesting} from '@angular/platform-browser/testing';
import {installDomObserverStubs} from '@mndw/sdk/testing';
import {defineMndwTestComponents} from '@mndw/ui/testing';
import {beforeEach} from 'vitest';
import {assertNoUnexpectedFakeBackendRequests} from './src/test-support/fake-backend';

// Each test file gets a fresh DOM window but shares this worker's module cache. The Angular platform keeps the
// `document` it was created with, so it is destroyed and rebuilt for every file.
getTestBed().resetTestEnvironment();
destroyPlatform();
getTestBed().initTestEnvironment(BrowserTestingModule, platformBrowserTesting());

installDomObserverStubs();
defineMndwTestComponents();

beforeEach(({onTestFinished}) => {
  onTestFinished(() => assertNoUnexpectedFakeBackendRequests());
});
