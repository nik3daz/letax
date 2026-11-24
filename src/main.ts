import { mount } from 'svelte';
import './app.css';
import App from './App.svelte';
import { registerOfflineServiceWorker } from './app/offline';

void registerOfflineServiceWorker();

const target = document.getElementById('app');
if (target) {
  mount(App, { target });
}
