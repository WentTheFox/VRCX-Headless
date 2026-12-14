// Shapes the scanner's function, case-label and call helpers must find.
import { applyUser } from './elsewhere.js';

export function handlePipeline(args) {
    switch (args.type) {
        case 'friend-online':
            applyUser(args.json);
            break;
        case 'friend-offline':
        case `friend-delete`:
            break;
        default:
            break;
    }
    const nested = () => {
        switch (args.type) {
            case 'not-a-label-of-handlePipeline':
                break;
        }
    };
    return nested;
}

export const applyLater = (json) => applyUser(json);

const store = {
    refresh() {
        database.addGamelog({});
        this.applyUser({});
    }
};

export { store };
