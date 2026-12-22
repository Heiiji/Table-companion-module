# Table Companion pour Foundry VTT

[English](README.md) · **Français**

Reliez votre monde Foundry VTT à l'app **Table Companion**, et invitez vos joueurs depuis Foundry VTT.

Vos joueurs ouvrent leur personnage sur leur téléphone ou leur tablette. Ce qu'ils lancent et dépensent dans l'app apparaît dans votre monde.

Le module est gratuit, l'app aussi : [tablecompanion.app](https://tablecompanion.app/fr/).

## Installer

1. Dans Foundry VTT, ouvrez **Modules complémentaires**, puis **Installer un module**.
2. Collez cette adresse dans **URL du manifeste**, puis installez :

   ```
   https://github.com/Heiiji/Table-companion-module/releases/latest/download/module.json
   ```

3. Ouvrez votre monde en tant que MJ et activez **Table Companion** dans la gestion des modules.

## Relier votre téléphone

La fenêtre **Table Companion** s'ouvre seule la première fois.

1. Cliquez sur **Créer l'utilisateur Companion**. L'app se connecte à votre monde avec lui.
2. Scannez le QR code avec l'appareil photo du téléphone : l'app s'ouvre.
3. Dans l'app, ouvrez votre table, puis **Réglages** et **Gérer la liaison Foundry**.
4. Tapez le mot de passe affiché dans la fenêtre, puis touchez **Lier**.

<img src="docs/images/create-fr.png" alt="La fenêtre quand l'utilisateur Companion manque : un grand bouton le crée" width="400">

C'est à faire une seule fois par monde.

## Inviter vos joueurs

1. Ouvrez votre table dans l'app.
2. Dans Foundry VTT, cliquez sur **Inviter les joueurs**, sous la liste des joueurs.
3. Cliquez sur **Montrer aux joueurs** : le QR code s'affiche chez toutes les personnes connectées au monde.

Les joueurs le scannent, ou tapent le code de six caractères dans l'app.

<img src="docs/images/invite-fr.png" alt="La fenêtre quand la table est ouverte : un QR code, le code à taper et les joueurs dans l'app" width="400">

Vous jouez en Wi-Fi local, sans table en ligne ? Montrez plutôt le QR code depuis votre app.

## Un souci ?

Le bouton sous la liste des joueurs devient doré quand quelque chose demande votre attention. Cliquez dessus : la fenêtre dit ce qui ne va pas et quoi faire.

| La fenêtre dit                       | Quoi faire                                                                                |
| ------------------------------------ | ----------------------------------------------------------------------------------------- |
| L'utilisateur Companion manque       | Cliquez sur **Créer l'utilisateur Companion**.                                            |
| Ouvrez Foundry VTT en HTTPS          | L'app ne peut pas se relier en HTTP simple. Utilisez l'adresse `https://` de votre monde. |
| Ce téléphone est-il le vôtre ?       | Comparez le code avec celui de votre app. Même code : **Relier**. Sinon : **Ignorer**.    |
| L'app est déconnectée                | Dans l'app : **Réglages**, puis **Gérer la liaison Foundry**.                             |
| L'app ne reconnaît pas ce navigateur | Dans l'app : **Réglages**, **Gérer la liaison Foundry**, puis **Réappairer**.             |
| L'app ne voit pas une fiche          | Cliquez sur **Rendre la fiche visible**.                                                  |
| Ouvrez votre table                   | Ouvrez-la dans l'app : l'invitation revient toute seule.                                  |

**Mot de passe perdu ?** Ouvrez **Réglages du lien** en bas de la fenêtre, puis **Nouveau mot de passe**.

**Ne vous connectez jamais vous-même à Foundry VTT en tant que Companion** : l'app serait déconnectée.

Toujours bloqué ? [Dites-nous ce que la fenêtre affiche](https://github.com/Heiiji/Table-companion-module/issues).

## Ce qui marche avec votre jeu

Il faut Foundry VTT 13 ou plus récent. Certaines fonctions demandent Foundry VTT 14.

| Système de jeu    | Foundry VTT | Version du système              |
| ----------------- | ----------- | ------------------------------- |
| Knight            | 13 ou plus  | 3.58.33 ou une 3.x plus récente |
| Cinquième Édition | 14 ou plus  | 6.0.0 ou une 6.x plus récente   |
| Pathfinder 2e     | 14          | 8.6.1 ou une 8.x plus récente   |

Avec un autre système de jeu, vous pouvez quand même relier l'app et inviter vos joueurs.

L'app marche aussi sans Foundry VTT et sans ce module.

## Vos données

- Le mot de passe de Companion s'affiche une seule fois, dans votre navigateur.
- L'app n'écoute que le téléphone que vous avez relié ; un joueur ne peut pas relier le sien à votre place.
- L'invitation est vue par les personnes à qui vous la montrez. Elle n'est pas enregistrée dans votre monde.

## En savoir plus

[Nouveautés](CHANGELOG.md) · [Contribuer](CONTRIBUTING.md) · [Licence MIT](LICENSE) · [Mentions des tiers](THIRD-PARTY-NOTICES.md)

Table Companion est un projet indépendant. Il n'est ni affilié à Foundry Gaming LLC, Antre Monde Éditions, Paizo Inc. ou Wizards of the Coast, ni approuvé par eux. Leurs noms servent seulement à dire avec quoi le module fonctionne.
