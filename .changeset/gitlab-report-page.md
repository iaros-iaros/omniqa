---
"omniqa": minor
---

A failed GitLab job has its report's page in one file, as a GitHub job has. In a GitLab job `omniqa test` and the deploy job's `omniqa sync` also write each kind's page as one file that carries its pictures (`report/omniqa-dev-e2e-report.html`), in the `report` folder the job keeps, and the last line of a failed run is the page's address among the job's artifacts (`…/-/jobs/<job>/artifacts/file/report/omniqa-dev-e2e-report.html`). Where GitLab Pages serve job artifacts the address shows the page in the browser; elsewhere GitLab offers the file as a download. The CI files a project has need no change.
