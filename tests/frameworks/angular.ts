import "@angular/compiler";
import { Component, InjectionToken, inject, signal } from "@angular/core";
import { bootstrapApplication } from "@angular/platform-browser";
import { injectLearningLog, provideLearning } from "@learning-sdk/angular";

const User = new InjectionToken("User", { factory: () => signal<object | null>(null) });

@Component({
  selector: "contacts-app",
  template: `
    <button (click)="user.set({})">Sign in</button>
    <button (click)="user.set({})">Refresh user</button>
    <button (click)="user.set(null)">Sign out</button>
    <button (click)="createContact()">New contact</button>
  `,
})
class App {
  readonly user = inject(User);
  private readonly log = injectLearningLog();

  createContact() {
    history.pushState(null, "", "/contacts/new?private=1");
    this.log("contact.created", { source: "editor" });
  }
}

void bootstrapApplication(App, {
  providers: [provideLearning(() => ({ captureWhen: inject(User) }))],
});
